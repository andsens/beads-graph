import {
  type PluginHandlerContext,
  type PluginServerContext,
  execCommand,
  spawnProcess,
  terminateProcess,
} from "@getpaseo/plugin/server";
import { homedir, hostname } from "node:os";
import { answerPrompt, followSessions, models, sendMessage, startSession, watchAgents } from "./server/bridge";
import { DEFAULT_BINARY } from "./server/default-binary";
import { NO_ICON_MODEL, Placers, followLocks, followPlacement, readStandingRules } from "./server/placer";
import { CoreLocks, PlacementQueue } from "./server/locks";
import { ICON_BATCH, followIcons } from "./server/icons";
import { repoFromRemote } from "./server/repo";
import { skillInstructions } from "./server/skill";
import { type TitleOf, issueTitles } from "./server/titles";
import { ViewServer } from "./server/view-server";
import {
  MCP_SERVER,
  NODE_LABEL,
  PLACER_LABEL,
  answerRpc,
  bridgeSettings,
  changeIconRpc,
  modelsRpc,
  reorderRpc,
  autoArchiveRpc,
  rulesStatusRpc,
  sendMessageRpc,
  sessionsSubscription,
  startSessionRpc,
} from "./shared/contracts";
import { repoOfRpc, viewUrlRpc, withMe } from "./shared/view";

type PaseoApi = PluginHandlerContext["paseo"];

const FILING_INSTRUCTIONS = skillInstructions();

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(bridgeSettings);
  const where = hostname();
  const log = (message: string) => console.error(`[beads-graph] ${message}`);
  // The daemon gives handlers and hooks one Paseo client per connection; the placement follower,
  // which runs outside any handler, uses the latest one seen.
  let latest: PaseoApi | null = null;
  // Every placer job takes a lock on its scope in the core first (aim-fal.73).
  const locks = new CoreLocks(() => {
    if (!following) throw new Error("no core yet");
    return following.base;
  });
  const placers = new Placers(log, locks);

  server.handle(sessionsSubscription, (_input, { paseo, push, signal }) => {
    latest = paseo;
    const stop = followSessions(
      (events) => watchAgents(paseo, events),
      where,
      (sessions, placers) => void push({ sessions, placers }),
      (message, error) => console.error(`[beads-graph] ${message}:`, error),
    );
    signal.addEventListener("abort", () => void stop(), { once: true });
  });

  server.handle(startSessionRpc, async (input, context) => {
    const paseo = (latest = context.paseo);
    const state = await settings.read();
    if (state.status !== "ready") throw new Error(`beads-graph settings: ${state.error}`);
    const title = (await titles())(input.nodeId);
    return { sessionId: await startSession(paseo, state.values, { ...input, title }) };
  });

  // aim-fal.87: what a start in the view can pick from
  server.handle(modelsRpc, async (_input, context) => {
    const paseo = (latest = context.paseo);
    const state = await settings.read();
    if (state.status !== "ready") throw new Error(`beads-graph settings: ${state.error}`);
    return models(paseo, state.values);
  });

  server.handle(sendMessageRpc, async ({ sessionId, text }, { paseo }) => {
    await sendMessage(paseo, sessionId, text);
    return {};
  });

  server.handle(answerRpc, async (answer, { paseo }) => {
    await answerPrompt(paseo, answer);
    return {};
  });

  const view = new ViewServer(
    (command, args) => spawnProcess(command, args, { stdio: "pipe", env: process.env }),
    (child) => terminateProcess(child, "SIGTERM"),
    (message) => console.error(`[beads-graph] ${message}`),
    undefined,
    DEFAULT_BINARY,
  );

  // The core's address: the configured view URL's, else the core this plugin starts. The first
  // time it is known, the plugin starts following the core's unplaced nodes (contract section 2)
  // and dispatches one placer per batch.
  let following: { base: string; stop: () => void } | null = null;
  let workspaceDir: string | undefined;
  const coreBase = async (): Promise<string> => {
    const state = await settings.read();
    if (state.status !== "ready") throw new Error(`beads-graph settings: ${state.error}`);
    const override = state.values.viewUrl.trim();
    const url = override || (await view.url(state.values));
    const base = new URL("./", url).toString();
    if (following?.base !== base) {
      following?.stop();
      const stopPlacement = followPlacement(
        base,
        (batch) => {
          workspaceDir = batch.workspace ?? workspaceDir;
          void place(batch.ids);
        },
        log,
      );
      const stopIcons = followIcons(base, (ids) => void makeIcons(ids), log);
      const stopLocks = followLocks(base, () => void queue.retry(), log);
      following = {
        base,
        stop: () => {
          stopPlacement();
          stopIcons();
          stopLocks();
        },
      };
    }
    void syncPlacementMode(base, state.values.autoPlace);
    return withMe(url, state.values.me);
  };

  // Issue titles from the core, for naming the sessions the plugin starts on nodes. Without a core, none.
  const titles = async (): Promise<TitleOf> => {
    try {
      return await issueTitles(new URL("./", await coreBase()).toString());
    } catch {
      return () => undefined;
    }
  };

  // The core keeps the mode (contract section 2): where it puts new nodes follows the setting.
  let syncedMode: string | null = null;
  const syncPlacementMode = async (base: string, auto: boolean) => {
    const key = `${base} ${auto}`;
    if (syncedMode === key) return;
    try {
      const res = await fetch(new URL("api/placement", base), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ auto }),
      });
      if (!res.ok) throw new Error(`PUT api/placement: ${res.status}`);
      syncedMode = key;
    } catch (error) {
      log(`setting the placement mode: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // Whether automatic placement may start a placer now; says why not in the log.
  const placementReady = async (ids: string[]): Promise<PaseoApi | null> => {
    const state = await settings.read();
    if (state.status === "ready" && !state.values.autoPlace) {
      if (following) void syncPlacementMode(following.base, false);
      return null; // automatic placement is off: they wait for a Reorder
    }
    if (state.status !== "ready" || !state.values.provider.trim()) {
      log(`${ids.length} unplaced nodes wait: set a provider in the beads-graph settings for placers`);
      return null;
    }
    if (following) void syncPlacementMode(following.base, true);
    if (!latest) {
      log(`${ids.length} unplaced nodes wait for Paseo's connection`);
      return null;
    }
    return latest;
  };

  const coreJson = async <T,>(path: string): Promise<T> => {
    if (!following) throw new Error("no core yet");
    const res = await fetch(new URL(path, following.base));
    if (!res.ok) throw new Error(`GET ${path}: ${res.status}`);
    return (await res.json()) as T;
  };

  // aim-fal.73: new issues get a placer unless their scope is locked (a rearrangement places them) or the last
  // placement placer still runs; then they wait, and go again when a lock is released.
  const queue = new PlacementQueue({
    dispatch: async (ids) => {
      const paseo = await placementReady(ids);
      const state = await settings.read();
      if (!paseo || state.status !== "ready") return "started"; // nothing to wait for: the core announces them again
      const id = await placers.dispatch(paseo, state.values, { kind: "placement", ids }, { cwd: workspaceDir ?? homedir() });
      if (!id) return "skipped";
      log(`placer ${id} started for ${ids.length} unplaced nodes`);
      return "started";
    },
    unplaced: async () => {
      const body = await coreJson<{ unplaced?: unknown }>("api/placement");
      return Array.isArray(body.unplaced) ? body.unplaced.filter((x): x is string => typeof x === "string") : [];
    },
    log,
  });

  const place = async (ids: string[]) => {
    if (!(await placementReady(ids))) return;
    try {
      await queue.announce(ids);
    } catch (error) {
      log(`starting a placer: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // The locks of placers that still work are renewed, those of placers that stopped released; a release lets waiting
  // placements go. Now and then the waiting ones try again anyway.
  let ticks = 0;
  const tending = setInterval(() => {
    void (async () => {
      if (!latest || !following) return;
      const released = await placers.tend(latest);
      if (released || ++ticks % 6 === 0) await queue.retry();
    })().catch((error) => log(`tending locks: ${error instanceof Error ? error.message : String(error)}`));
  }, 10_000);

  // The core's br workspace directory, when it says.
  const coreDir = async (): Promise<string | undefined> => {
    if (workspaceDir || !following) return workspaceDir;
    try {
      const res = await fetch(new URL("api/workspace", following.base));
      return res.ok ? ((await res.json()) as { dir?: string }).dir : undefined;
    } catch {
      return undefined;
    }
  };

  // Where icon agents work: the core's workspace directory, else the home directory.
  const iconCwd = async (): Promise<string> => (await coreDir()) ?? homedir();

  // Project icons (aim-fal.46): one small-model agent per batch of projects without one, one at a
  // time, only once a model for them is set.
  const makeIcons = async (missing: string[]) => {
    const state = await settings.read();
    if (state.status !== "ready" || !state.values.iconProvider.trim() || !latest) return;
    const ids = missing.slice(0, ICON_BATCH);
    try {
      const id = await placers.dispatch(latest, state.values, { kind: "icons", ids }, { cwd: await iconCwd() });
      if (id) log(`icon agent ${id} started for ${ids.join(", ")}`);
    } catch (error) {
      log(`starting an icon agent: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // A redraw of one project icon on the user's request (aim-fal.60), from the root's details.
  server.handle(changeIconRpc, async ({ nodeId, text }, context) => {
    latest = context.paseo;
    const state = await settings.read();
    if (state.status !== "ready") throw new Error(`beads-graph settings: ${state.error}`);
    if (!state.values.iconProvider.trim()) throw new Error(NO_ICON_MODEL);
    await coreBase();
    const job = { kind: "redraw-icon" as const, id: nodeId, request: text };
    const sessionId = await placers.dispatch(context.paseo, state.values, job, { cwd: await iconCwd() });
    if (sessionId) log(`icon agent ${sessionId} started to redraw ${nodeId}`);
    return { sessionId };
  });

  server.handle(viewUrlRpc, async (_input, context) => {
    latest = context.paseo;
    return { url: await coreBase() };
  });

  server.handle(reorderRpc, async ({ scope, level, steering, restructure, workspaceId, cwd }, context) => {
    latest = context.paseo;
    const state = await settings.read();
    if (state.status !== "ready") throw new Error(`beads-graph settings: ${state.error}`);
    await coreBase();
    // aim-fal.72: a placer that may restructure learns where the br store is, the one the core shows.
    const store = restructure ? { db: state.values.db.trim() || undefined, dir: await coreDir() } : undefined;
    const job = { kind: "reorder" as const, scope, level, steering, restructure, store };
    const sessionId = await placers.dispatch(context.paseo, state.values, job, { workspaceId, cwd });
    return { sessionId };
  });

  // aim-fal.83.1, Auto-archive: an agent that archives finished work in a scope, started the way placers are.
  server.handle(autoArchiveRpc, async ({ scope, workspaceId, cwd }, context) => {
    latest = context.paseo;
    const state = await settings.read();
    if (state.status !== "ready") throw new Error(`beads-graph settings: ${state.error}`);
    await coreBase();
    const sessionId = await placers.dispatch(context.paseo, state.values, { kind: "archive", scope }, { workspaceId, cwd });
    if (sessionId) log(`auto-archive agent ${sessionId} started for ${scope}`);
    return { sessionId };
  });

  // The settings screen shows whether the standing rules file reads (aim-fal.59); the path may be
  // one not saved yet.
  server.handle(rulesStatusRpc, async ({ path }) => {
    if (!path.trim()) return { ok: true, message: "" };
    const read = await readStandingRules(path);
    if (read.text === null) return { ok: false, message: read.problem ?? "" };
    const lines = read.text.split("\n").length;
    return { ok: true, message: `Read: ${lines} ${lines === 1 ? "line" : "lines"}. Placers started from now on get them.` };
  });

  // Every interactive agent gets the skill for filing issues (skills/filing-issues/SKILL.md), unless
  // the setting filingSkill is off (settings that can't be read count as on), so the
  // issues any agent files read well in the graph. Paseo hands it to the providers that take an
  // appended system prompt; see the README of skills/. Agents on nodes and placers also get the
  // core's MCP server, at the core's current address on every launch, so a restarted core on a new
  // port reaches them too, with the agent's ID in the URL. Neither is stored with the agent.
  server.addHook("agent.open.before", async ({ request }, context) => {
    latest = context.paseo;
    if (request.purpose !== "interactive") return;
    const state = await settings.read();
    const skillOn = state.status !== "ready" || state.values.filingSkill;
    const withSkill = skillOn
      ? { ...request, appendSystemPrompt: [...(request.appendSystemPrompt ?? []), FILING_INSTRUCTIONS] }
      : request;
    if (!request.labels[NODE_LABEL] && !request.labels[PLACER_LABEL]) return withSkill;
    // A placer's lock goes to it before its first call (aim-fal.73).
    const job = request.labels[PLACER_LABEL];
    if (job) await placers.claim(job, request.agentId).catch((error) => log(`handing a lock to ${request.agentId}: ${error}`));
    if (MCP_SERVER in request.mcpServers) return withSkill;
    try {
      // ?agent= names the agent in the core's event: attention, so the view can tell placers' frames apart
      const mcp = new URL("mcp", new URL("./", await coreBase()));
      mcp.searchParams.set("agent", request.agentId);
      const url = mcp.toString();
      return { ...withSkill, mcpServers: { ...request.mcpServers, [MCP_SERVER]: { type: "http", url } } };
    } catch (error) {
      log(`no layout MCP server for agent ${request.agentId}: ${error instanceof Error ? error.message : String(error)}`);
      return withSkill;
    }
  });

  server.handle(repoOfRpc, async ({ directory }) => {
    try {
      const { stdout } = await execCommand("git", ["-C", directory, "remote", "get-url", "origin"], {
        timeout: 5_000,
      });
      return { repo: repoFromRemote(stdout) };
    } catch {
      return { repo: null };
    }
  });

  return () => {
    following?.stop();
    clearInterval(tending);
    return view.stop();
  };
}
