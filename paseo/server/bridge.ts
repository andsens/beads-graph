import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  NODE_LABEL,
  type BridgeSettings,
  type Session,
} from "../shared/contracts";
import type { Answer } from "../shared/contracts";
import { type AgentLike, SessionIndex, permissionResponse } from "./sessions";
import { NODE_SESSION_PROMPT } from "../shared/node-session-prompt";
import { withId } from "./titles";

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
 * Follows the sessions on nodes and the running placers, and pushes both whole on load and on
 * every change of either. Updates
 * that arrive before the first full list are dropped: the list includes them. Returns the stop
 * function.
 */
export function followSessions(
  watch: (events: AgentEvents) => () => Promise<void>,
  where: string,
  push: (sessions: Session[], placers: string[]) => void,
  log: (message: string, error: unknown) => void = () => {},
): () => Promise<void> {
  const index = new SessionIndex(where);
  let loaded = false;
  const changed = (didChange: boolean) => {
    const first = !loaded;
    loaded = true;
    if (didChange || first) push(index.sessions(), index.placers());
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
  return NODE_SESSION_PROMPT.split("<id>").join(nodeId);
}

export interface StartInput {
  nodeId: string;
  /** The issue title, for the agent title `<title> (<id>)`; without it the title is the bare ID. */
  title?: string;
  workspaceId?: string;
  cwd?: string;
}

/**
 * The agent config of the settings. `provider` goes to the SDK whole: its create takes
 * `provider/model` and splits it itself (parseProviderModel in @getpaseo/client 0.18.0), and
 * refuses a provider without a model.
 */
export function agentConfig(settings: BridgeSettings): { provider: string; modeId?: string } {
  const provider = settings.provider.trim();
  if (!provider) throw new Error("No provider set for new sessions (beads-graph settings).");
  const slash = provider.indexOf("/");
  if (slash <= 0 || slash === provider.length - 1) {
    throw new Error(`beads-graph settings: provider must be provider/model, e.g. claude/claude-sonnet-5-5 (is "${provider}")`);
  }
  const mode = settings.modeId.trim();
  return { provider, ...(mode ? { modeId: mode } : {}) };
}

/** Starts an agent on a node, its node ID in its label. Returns the agent ID. */
export async function startSession(
  paseo: PaseoApi,
  settings: BridgeSettings,
  input: StartInput,
): Promise<string> {
  const options = {
    config: agentConfig(settings),
    title: withId(input.nodeId, input.title),
    prompt: firstPrompt(input.nodeId),
    labels: { [NODE_LABEL]: input.nodeId },
  };
  const workspace = await workspaceFor(paseo, input, "Starting a session");
  return (await workspace.agents.create(options)).id;
}

/**
 * Where an agent the bridge starts opens: the workspace given (the graph screen's), else the
 * workspace Paseo has for the directory, which `workspaces.open` finds or creates once
 * (findOrCreateWorkspaceForDirectory in the daemon). `agents.create` with a bare `cwd` would make
 * a new workspace for every agent.
 */
export async function workspaceFor(
  paseo: PaseoApi,
  where: { workspaceId?: string; cwd?: string },
  what: string,
): Promise<ReturnType<PaseoApi["workspaces"]["ref"]>> {
  if (where.workspaceId) return paseo.workspaces.ref(where.workspaceId);
  if (where.cwd) return paseo.workspaces.open(where.cwd);
  throw new Error(`${what} needs a workspace or a directory.`);
}

export async function sendMessage(paseo: PaseoApi, sessionId: string, text: string): Promise<void> {
  await paseo.agents.ref(sessionId).send(text);
}

/**
 * Answers a pending permission (aim-fal.53) through the agent handle's respondToPermission
 * (@getpaseo/client 0.18.0, PaseoAgentHandle), which the MCP tool respond_to_permission also
 * reaches. The daemon refuses a question allowed without an answer and keeps it pending.
 */
export async function answerPrompt(paseo: PaseoApi, answer: Answer): Promise<void> {
  const response = permissionResponse(answer);
  const agent = paseo.agents.ref(answer.sessionId);
  await agent.respondToPermission({ requestId: answer.promptId, response });
}
