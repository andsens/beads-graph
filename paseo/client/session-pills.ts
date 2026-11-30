import type { PluginClientContext } from "@getpaseo/plugin/client";
import { NODE_LABEL } from "../shared/contracts";

/** The node an agent snapshot's label names, or null. */
export function nodeOfLabels(labels: Readonly<Record<string, string>> | null | undefined): string | null {
  const id = labels?.[NODE_LABEL]?.trim();
  return id ? id : null;
}

/** The fields of an agent snapshot that decide its pill. */
export interface AgentLike {
  readonly id: string;
  readonly workspaceId?: string | null;
  readonly labels?: Readonly<Record<string, string>> | null;
}

/** What a pill needs to know: where it sits and which node it shows. */
export interface PillTarget {
  readonly agentId: string;
  readonly workspaceId: string;
  readonly nodeId: string;
}

/**
 * One "Show on graph" composer pill per agent that works on a node (aim-fal.64), kept in step with
 * the agent list: `add` registers the pill of a target and returns its remover. An agent without a
 * node label, or without a workspace, has no pill. A pill whose agent moves to another node or
 * workspace is registered anew.
 */
export class SessionPills {
  private readonly pills = new Map<string, { target: PillTarget; remove: () => void }>();

  constructor(private readonly add: (target: PillTarget) => () => void) {}

  /** The targets with a pill now, for tests and logs. */
  targets(): PillTarget[] {
    return [...this.pills.values()].map((pill) => pill.target);
  }

  replace(agents: Iterable<AgentLike>): void {
    const seen = new Set<string>();
    for (const agent of agents) {
      seen.add(agent.id);
      this.upsert(agent);
    }
    for (const id of [...this.pills.keys()]) if (!seen.has(id)) this.remove(id);
  }

  upsert(agent: AgentLike): void {
    const nodeId = nodeOfLabels(agent.labels);
    const workspaceId = agent.workspaceId || null;
    const current = this.pills.get(agent.id);
    if (!nodeId || !workspaceId) return this.remove(agent.id);
    if (current && current.target.nodeId === nodeId && current.target.workspaceId === workspaceId) return;
    this.remove(agent.id);
    const target = { agentId: agent.id, workspaceId, nodeId };
    this.pills.set(agent.id, { target, remove: this.add(target) });
  }

  remove(agentId: string): void {
    const pill = this.pills.get(agentId);
    if (!pill) return;
    this.pills.delete(agentId);
    pill.remove();
  }

  clear(): void {
    this.replace([]);
  }
}

/** The daemon's maximum page size for lists. */
const PAGE_LIMIT = 200;

type Paseo = PluginClientContext["paseo"];
type ListResult = Awaited<ReturnType<Paseo["agents"]["list"]>>;

async function allAgents(paseo: Paseo, first: ListResult): Promise<AgentLike[]> {
  const agents: AgentLike[] = first.entries.map((entry) => entry.agent);
  let page = first.pageInfo;
  while (page.hasMore && page.nextCursor) {
    const next = await paseo.agents.list({ page: { limit: PAGE_LIMIT, cursor: page.nextCursor } });
    agents.push(...next.entries.map((entry) => entry.agent));
    page = next.pageInfo;
  }
  return agents;
}

/**
 * Follows the host's agents (archived ones left out, as the list does by default) into `pills`: the
 * whole list on start and after each reconnect, single upserts and removals in between. Returns the
 * stop function, which also removes the pills.
 */
export function followAgents(paseo: Paseo, pills: SessionPills, log: (error: unknown) => void): () => void {
  let stopped = false;
  let generation = 0;
  let stop: () => void = () => {};

  const load = (first: ListResult) => {
    const mine = ++generation;
    allAgents(paseo, first)
      .then((agents) => {
        if (!stopped && mine === generation) pills.replace(agents);
      })
      .catch(log);
  };

  (async () => {
    const first = await paseo.agents.list({ subscribe: {}, page: { limit: PAGE_LIMIT } });
    const subscription = first.subscription;
    if (stopped) return void (await subscription.release());
    load(first);
    const unsubscribe = subscription.subscribe({
      snapshot: (snapshot) => load(snapshot),
      update: (message) => {
        if (message.type !== "agent_update" || stopped) return;
        const update = message.payload;
        if (update.kind === "upsert") pills.upsert(update.agent);
        else pills.remove(update.agentId);
      },
      error: log,
    });
    stop = () => {
      unsubscribe();
      void subscription.release();
    };
  })().catch(log);

  return () => {
    stopped = true;
    stop();
    pills.clear();
  };
}
