import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  NODE_LABEL,
  type BridgeSettings,
  type Session,
} from "../shared/contracts";
import { type AgentLike, SessionIndex } from "./sessions";

/** The daemon's maximum page size for agent lists. */
const PAGE_LIMIT = 200;

/**
 * Archived agents too: they are the done sessions of a node, and a double click on a node whose
 * sessions are all done opens the latest of them (docs/contracts.md, section 4).
 */
const FILTER = { includeArchived: true };

type PaseoApi = PluginHandlerContext["paseo"];
type ListResult = Awaited<ReturnType<PaseoApi["agents"]["list"]>>;

export interface AgentEvents {
  replace(agents: AgentLike[]): void;
  upsert(agent: AgentLike): void;
  remove(agentId: string): void;
  error(error: unknown): void;
}

async function restOfList(paseo: PaseoApi, first: ListResult): Promise<AgentLike[]> {
  const agents: AgentLike[] = first.entries.map((entry) => entry.agent);
  let page = first.pageInfo;
  while (page.hasMore && page.nextCursor) {
    const next = await paseo.agents.list({
      filter: FILTER,
      page: { limit: PAGE_LIMIT, cursor: page.nextCursor },
    });
    agents.push(...next.entries.map((entry) => entry.agent));
    page = next.pageInfo;
  }
  return agents;
}

/**
 * Follows the daemon's agents, archived ones included: the whole list on start and after each
 * reconnect (a subscription snapshot), single upserts and removals in between. Returns the stop
 * function.
 */
export function watchAgents(paseo: PaseoApi, events: AgentEvents): () => Promise<void> {
  let stopped = false;
  let release: (() => Promise<void>) | null = null;
  let unsubscribe: (() => void) | null = null;
  let generation = 0;

  const load = (first: ListResult) => {
    const mine = ++generation;
    restOfList(paseo, first)
      .then((agents) => {
        if (!stopped && mine === generation) events.replace(agents);
      })
      .catch(events.error);
  };

  (async () => {
    const first = await paseo.agents.list({
      subscribe: {},
      filter: FILTER,
      page: { limit: PAGE_LIMIT },
    });
    const subscription = first.subscription;
    if (stopped) {
      await subscription.release();
      return;
    }
    release = () => subscription.release();
    load(first);
    unsubscribe = subscription.subscribe({
      snapshot: (snapshot) => load(snapshot),
      update: (message) => {
        if (message.type !== "agent_update") return;
        const update = message.payload;
        if (update.kind === "upsert") events.upsert(update.agent);
        else events.remove(update.agentId);
      },
      error: events.error,
    });
  })().catch(events.error);

  return async () => {
    stopped = true;
    unsubscribe?.();
    await release?.();
  };
}

/**
 * Follows the sessions on nodes and pushes the whole list on load and on every change. Updates
 * that arrive before the first full list are dropped: the list includes them. Returns the stop
 * function.
 */
export function followSessions(
  watch: (events: AgentEvents) => () => Promise<void>,
  where: string,
  push: (sessions: Session[]) => void,
  log: (message: string, error: unknown) => void = () => {},
): () => Promise<void> {
  const index = new SessionIndex(where);
  let loaded = false;
  const changed = (didChange: boolean) => {
    const first = !loaded;
    loaded = true;
    if (didChange || first) push(index.sessions());
  };
  return watch({
    replace: (agents) => changed(index.replace(agents)),
    upsert: (agent) => {
      if (loaded) changed(index.upsert(agent));
    },
    remove: (agentId) => {
      if (loaded) changed(index.remove(agentId));
    },
    error: (error) => log("watching agents failed", error),
  });
}

/** The first prompt of an agent started on a node. */
export function firstPrompt(nodeId: string): string {
  return [
    `Work on ${nodeId}. Start with \`br show ${nodeId}\` and the issues it links to.`,
    `Claim it first: \`br update ${nodeId} --claim --actor claude --harness paseo --agent-name $PASEO_AGENT_ID\`.`,
  ].join("\n");
}

export interface StartInput {
  nodeId: string;
  workspaceId?: string;
  cwd?: string;
}

/**
 * The agent config of the settings: `provider` is `provider/model` or a provider alone. The SDK's
 * create takes them apart (`AgentSessionConfig.provider` and `.model`); only Paseo's MCP tools
 * split a `provider/model` string themselves.
 */
export function agentConfig(settings: BridgeSettings): { provider: string; model?: string; modeId?: string } {
  const value = settings.provider.trim();
  if (!value) throw new Error("No provider set for new sessions (beads-graph settings).");
  const slash = value.indexOf("/");
  const provider = slash > 0 ? value.slice(0, slash).trim() : value;
  const model = slash > 0 ? value.slice(slash + 1).trim() : "";
  const mode = settings.modeId.trim();
  return { provider, ...(model ? { model } : {}), ...(mode ? { modeId: mode } : {}) };
}

/** Starts an agent on a node, its node ID in its label. Returns the agent ID. */
export async function startSession(
  paseo: PaseoApi,
  settings: BridgeSettings,
  input: StartInput,
): Promise<string> {
  const options = {
    config: agentConfig(settings),
    title: input.nodeId,
    prompt: firstPrompt(input.nodeId),
    labels: { [NODE_LABEL]: input.nodeId },
  };
  if (input.workspaceId) {
    const agent = await paseo.workspaces.ref(input.workspaceId).agents.create(options);
    return agent.id;
  }
  if (input.cwd) {
    const agent = await paseo.agents.create({ ...options, cwd: input.cwd });
    return agent.id;
  }
  throw new Error("Starting a session needs a workspace or a directory.");
}

export async function sendMessage(paseo: PaseoApi, sessionId: string, text: string): Promise<void> {
  await paseo.agents.ref(sessionId).send(text);
}
