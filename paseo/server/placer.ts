import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { type BridgeSettings, NODE_LABEL, PLACER_LABEL } from "../shared/contracts";
import { agentConfig, workspaceFor } from "./bridge";
import { iconPrompt, iconTitle, redrawPrompt, redrawTitle } from "./icons";
import type { CoreLocks, LockRequest } from "./locks";

type PaseoApi = PluginHandlerContext["paseo"];

/**
 * What a placer agent does (docs/contracts.md, sections 2 and 4): place the nodes the core
 * announced as unplaced, or reorder the layout of a scope (`everything`, `repo:<owner>/<name>`,
 * `idea:<id>`, the names the view uses for its cameras).
 */
export type PlacerJob =
  | { kind: "placement"; ids: string[] }
  | { kind: "reorder"; scope: string; level?: ReorderLevel; steering?: string; restructure?: boolean; store?: BrStore }
  | { kind: "icons"; ids: string[] }
  | { kind: "redraw-icon"; id: string; request: string }
  /** aim-fal.83.1, Auto-archive: archive finished work in a scope. */
  | { kind: "archive"; scope: string };

/**
 * How deep a reorder goes (aim-fal.59): `all` may move every node of the scope; `areas` moves
 * projects and loose roots whole, as the core pushes them (aim-fal.46), and rearranges nothing
 * inside them.
 */
export type ReorderLevel = "all" | "areas";

/**
 * Where the br store of the graph is, for a reorder that may restructure (aim-fal.72): `db`, the
 * database path of the settings, else `dir`, the core's br workspace directory, where br finds it
 * the way the core did. Neither: br finds it on its own.
 */
export interface BrStore {
  db?: string;
  dir?: string;
}

/**
 * The standing rules of the settings (aim-fal.59): the text of the file `rulesFile` names, read
 * anew for every placer so edits apply without a reload. `text` is null when there are none:
 * no file set, or one that is empty or can't be read (`problem` says which, for the log).
 */
export async function readStandingRules(path: string): Promise<{ text: string | null; problem?: string }> {
  const trimmed = path.trim();
  if (!trimmed) return { text: null };
  const full = trimmed === "~" ? homedir() : trimmed.startsWith("~/") ? `${homedir()}${trimmed.slice(1)}` : trimmed;
  try {
    const text = (await readFile(full, "utf8")).trim();
    if (!text) return { text: null, problem: `the standing rules file ${full} is empty; placers run without rules` };
    return { text };
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error));
    return { text: null, problem: `the standing rules file ${full} can't be read (${reason}); placers run without rules` };
  }
}

export interface Where {
  workspaceId?: string;
  cwd?: string;
}

/** The scope names of contract section 2, as a reorder takes them; null for anything else. */
export function parseScope(scope: string): { kind: "everything" } | { kind: "repo"; repo: string } | { kind: "idea"; id: string } | null {
  if (scope === "everything") return { kind: "everything" };
  const repo = /^repo:([^/\s]+\/[^/\s]+)$/.exec(scope);
  if (repo) return { kind: "repo", repo: repo[1]! };
  const idea = /^idea:(\S+)$/.exec(scope);
  if (idea) return { kind: "idea", id: idea[1]! };
  return null;
}

/** Why an icon agent can't start: the setting it needs is empty (aim-fal.60 shows this in the view). */
export const NO_ICON_MODEL = "No icon model is set: set Icon model in the beads-graph settings (a provider/model), then try again.";

/** One placer at a time per job key: one for new nodes, one per reorder scope. */
export function jobKey(job: PlacerJob): string {
  if (job.kind === "redraw-icon") return `icon:${job.id}`;
  if (job.kind === "archive") return `archive:${job.scope}`;
  return job.kind === "reorder" ? `reorder:${job.scope}` : job.kind;
}

/**
 * The title of a placer agent: `Placer` and what it places, so tabs and lists that cut titles
 * short still tell placers apart from sessions on nodes: `Placer (aim-fal)`, `Placer (owner/name)`,
 * `Placer (whole graph)`, `Placer (3 new nodes)`.
 */
export function placerTitle(job: PlacerJob): string {
  if (job.kind === "icons") return iconTitle(job.ids);
  if (job.kind === "redraw-icon") return redrawTitle(job.id);
  if (job.kind === "placement") return `Placer (${job.ids.length === 1 ? job.ids[0] : `${job.ids.length} new nodes`})`;
  const scope = parseScope(job.scope);
  const what = !scope || scope.kind === "everything" ? "whole graph" : scope.kind === "repo" ? scope.repo : scope.id;
  return job.kind === "archive" ? `Auto-archive (${what})` : `Placer (${what})`;
}

/** Where the rest of the guidance is: Claude Code cuts MCP server instructions at 4,096 characters (aim-fal.61). */
const TOOL_GUIDANCE =
  "The rest of its guidance is in the descriptions of its tools: projects, sections and the rearrange steps in layout_read, the rules and the checks in layout_place, routing (rule 8) in layout_route, the scheme catalogue in layout_metrics. Read those before you place anything.";

/**
 * The first prompt of a placer. The how is in the beads-graph MCP server's instructions and tool descriptions
 * (aim-fal.61: the instructions point to the descriptions that hold the rest). `rules`:
 * the standing rules, given to placements and reorders alike; a reorder adds its steering.
 */
export function placerPrompt(job: PlacerJob, rules: string | null = null): string {
  if (job.kind === "icons") return iconPrompt(job.ids);
  if (job.kind === "redraw-icon") return redrawPrompt(job.id, job.request);
  if (job.kind === "archive") return archivePrompt(job.scope);
  if (job.kind === "placement") {
    return withGuidance(rules, null, [
      `New issues in the beads graph need a place in its layout: ${job.ids.join(", ")}.`,
      `Use the beads-graph MCP server and follow its instructions. ${TOOL_GUIDANCE} Call layout_unplaced for the current list. For each node, read around its parent (layout_read), place it with layout_place, and check with layout_metrics until it reports no overlaps at those nodes. Use layout_render only when the numbers don't settle it.`,
      "Leave every other node where it is, unless one has to move a little to make room in the same group. Don't change the issues themselves. The core holds a lock for you on these nodes and their siblings while you work: it refuses a write anywhere else, and the refusal names the nodes outside.",
      "You're done when layout_unplaced is empty.",
    ]);
  }
  const scope = parseScope(job.scope);
  const [what, selector] =
    !scope || scope.kind === "everything"
      ? ["the whole graph", `{"all": true}`]
      : scope.kind === "repo"
        ? [`the part of the graph that belongs to ${scope.repo}`, `{"repo": "${scope.repo}"}`]
        : [`${scope.id} and its descendants`, `{"subtree": "${scope.id}"}`];
  const steering = job.steering?.trim() || null;
  const restructure = job.restructure === true;
  // aim-fal.72: with Allow restructure, the structure in br comes first, then the layout as without it.
  const first = restructure ? [restructurePrompt(what, selector, job.store ?? {})] : [];
  if (job.level === "areas") {
    return withGuidance(rules, steering, [
      ...first,
      `Rearrange the areas of ${what} in the beads graph, following the beads-graph MCP server's instructions. ${TOOL_GUIDANCE} Move each project (an idea with children, drawn as its base) and each root without children as a whole, and change nothing inside them. This is the level "only areas": the nodes of a project keep their places relative to each other.`,
      `First measure it: layout_metrics with ${selector}. Then layout_read with ${selector} to see the projects and loose roots and how they sit. Move each one with layout_move, its root in \`ids\` and \`subtree: true\`, never a single node of a project. Group and order the areas by what they are about and by the edges between them, so edges between projects stay short and the whole stays compact, with a little clear space between neighbours. Use layout_render only when the numbers don't settle it.`,
      `Place the nodes of ${what} that layout_unplaced lists into their project, as for new nodes: into the free space where the project's scheme puts them, without rearranging the rest.`,
      `Leave nodes outside ${what} where they are: the core holds a lock on ${what} for you while you work and refuses a write outside it, naming the nodes outside. And ${restructure ? "change nothing in br beyond the structure above" : "don't change the issues themselves"}. At the end, measure again with the same selector. ${restructure ? `${CHANGES_REPORT} Then report` : "Report"} how you arranged the areas and why, then the bounds, overlaps and crossings before and after.`,
    ]);
  }
  return withGuidance(rules, steering, [
    ...first,
    `Rearrange the layout of ${what} in the beads graph, following the beads-graph MCP server's instructions. ${TOOL_GUIDANCE} Fit the layout to the subject matter: work out the sections, pick a scheme from the catalogue (in the description of layout_metrics) for each section, from its signals, and lay each section out in its scheme. Radial is one scheme among many. Rules for every scheme: blocks chains in one direction, decisions beside what they govern, no overlaps, compact sections with short edges. Crossings cost little now: never spread a layout out to remove them, and use hub and spokes only for a real hub, with its leaves close.`,
    `First measure it: layout_metrics with ${selector}. Then layout_read with ${selector}, decide the sections and their schemes, and place section by section: layout_place for nodes, layout_move for whole sections. You may move every node of ${what}. Use layout_render only when the numbers don't settle it.`,
    `Place every node of ${what} that layout_unplaced lists, too: new nodes may wait in an area beside the graph until someone places them.`,
    `Leave nodes outside ${what} where they are: the core holds a lock on ${what} for you while you work and refuses a write outside it, naming the nodes outside. And ${restructure ? "change nothing in br beyond the structure above" : "don't change the issues themselves"}. At the end, measure again with the same selector. ${restructure ? `${CHANGES_REPORT} Then report` : "Report"} each section: its top node or its nodes, the scheme you chose and the reason for it. Then the bounds, overlaps and crossings before and after.`,
  ]);
}

/**
 * The prompt of an Auto-archive agent (aim-fal.83.1, Anders: "Nobody's going to go through all nodes to archive
 * them. That needs to be a job for an agent."): it archives finished work in the scope through the core's
 * graph_archive tool, whole projects or epics rather than single leaves, by its own judgement, and reports each
 * subtree it archived. Undo is the view's archive: Unarchive.
 */
export function archivePrompt(scopeName: string): string {
  const scope = parseScope(scopeName);
  const [what, selector] =
    !scope || scope.kind === "everything"
      ? ["the whole graph", `{"all": true}`]
      : scope.kind === "repo"
        ? [`the part of the graph that belongs to ${scope.repo}`, `{"repo": "${scope.repo}"}`]
        : [`${scope.id} and its descendants`, `{"subtree": "${scope.id}"}`];
  return [
    `Archive the finished work in ${what} in the beads graph, so done issues stop crowding it. Use the beads-graph MCP server: layout_read with ${selector} lists the issues of the scope with their status, type and parent (page through it when it says there is more); \`br show <id>\` gives the text of an issue when you need it.`,
    "Archive with graph_archive: it archives an issue together with its whole subtree. Archive finished work as a whole: a project or an epic whose work is done, at the highest issue where that holds, rather than single leaves. Leave a closed issue whose parent still has open work where it is; it goes with its parent later. A subtree that still holds open issues stays, unless the open ones are clearly finished or abandoned (a done epic left open after its children closed); when in doubt, leave it. Check each candidate with `dryRun: true` first: `open` lists what in it isn't closed.",
    `Stay inside ${what}. Change nothing else: no status, text, edges or layout, and don't close or reopen issues. Archiving is undone in the view: the Archive button beside the search finds an archived issue, and Unarchive puts it back.`,
    "Report each subtree you archived, one per line: its top issue's ID and title, how many issues it held, and in a few words why it counted as finished (say so where it held open issues). Then the candidates you left and why. Say so when you archived nothing.",
  ].join("\n\n");
}

/** How a restructuring placer reports what it changed in br, so the user can review it and undo it. */
const CHANGES_REPORT =
  "Begin your report with every change you made in br, one per line: what changed, the br command you ran, and the br command that undoes it. Say so when you changed nothing.";

/**
 * The paragraph a reorder with Allow restructure (aim-fal.72) starts with: first fix the structure
 * of the scope in br (blocks and related dependencies, new epics as bases, re-parenting) with the
 * br CLI as actor claude, following the steering and the standing rules; issues keep their text.
 */
export function restructurePrompt(what: string, selector: string, store: BrStore): string {
  const db = store.db?.trim();
  const dir = store.dir?.trim();
  const where = db
    ? `The store of the graph is ${db}: pass \`--db ${db}\` to every br command.`
    : dir
      ? `The br workspace of the graph is ${dir}: run br there (\`cd ${dir}\` first).`
      : "Run br as it finds the store on its own.";
  return [
    `Allow restructure: before you lay anything out, fix the structure of ${what} in br, following the steering and the standing rules below. layout_read with ${selector} lists the issues of the scope and their edges; \`br show <id>\` gives the text of an issue.`,
    `First step, before you add anything: review the existing edges of ${what} and remove those that don't hold, each only with a clear reason. These are the same pair linked twice (say \`related\` and \`blocks\`), a \`blocks\` edge A→C that A→B→C already implies, a \`related\` edge that only restates a parent-child link, an edge to a "moved to" note where a direct edge to its target exists, and any edge the steering or the standing rules say is wrong. Each removal goes in the report with its reason and the command that undoes it (\`br dep add\` with the same type).`,
    `You may add and remove \`blocks\` and \`related\` dependencies between issues of the scope (\`br dep add <issue> <depends-on> --type blocks|related\`, \`br dep remove <issue> <depends-on> --type …\`), create epics as new bases (\`br create --type epic\`) and re-parent issues of the scope under them (\`br update <id> --parent <epic>\`). An edge that a blocks chain needs goes from the issue that waits to the one it waits on.`,
    `Use the br CLI through the shell, with \`--actor claude\` on every command that writes. ${where}`,
    "Issues keep their text: never close, delete or reopen an issue, and never change the title, description, status, priority, assignee or labels of an existing one. A new epic follows your rules for filing issues: its title and description, the account label of the issues it gathers, and links to the work around it. Touch only issues of the scope, and add an edge to an issue outside it only where the steering asks for it. Note each change as you make it.",
    "Then lay out the result as below, new epics included: layout_unplaced lists them while they wait for a place, and each goes where the base of the issues under it belongs.",
  ].join(" ");
}

/**
 * A prompt with the standing rules and the steering of a reorder after its paragraphs. They rank
 * above the scheme catalogue and the re-layout threshold of the MCP server's instructions; a rule
 * the placer can't apply goes in its report.
 */
function withGuidance(rules: string | null, steering: string | null, paragraphs: string[]): string {
  const out = [...paragraphs];
  if (rules) {
    out.push(
      "Standing rules. The user keeps these arranging preferences for every placement and rearrangement. They come before the scheme catalogue and the threshold for re-laying out a project in the MCP server's guidance: where a rule asks for something, do it, within the scope of this job (and the level, for a rearrangement). Apply what you can with your tools, and name in your report each rule you couldn't apply and why.",
      fence(rules),
    );
  }
  if (steering) {
    out.push(
      "Steering for this rearrangement, from the user. It comes before the scheme catalogue and the re-layout threshold too, and where it conflicts with a standing rule, the steering wins for this rearrangement. Name in your report anything of it you couldn't apply and why.",
      fence(steering),
    );
  }
  return out.join("\n\n");
}

/** Free text from the user, set apart so it can't run into the prompt around it. */
function fence(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const marks = "`".repeat(longest + 1);
  return `${marks}\n${text.trim()}\n${marks}`;
}

/**
 * The lock a job takes in the core (aim-fal.73), under a placeholder holder until the agent has an ID: a rearrangement
 * its scope, a placement its nodes (the core adds their siblings), icon agents their project roots.
 */
export function lockRequest(job: PlacerJob, holder: string): LockRequest | null {
  // Archiving writes no layout, and a lock of its own would be a new kind in the core's /api/locks.
  if (job.kind === "archive") return null;
  const name = placerTitle(job);
  if (job.kind === "reorder") return { holder, name, job: "rearrange", scope: job.scope };
  if (job.kind === "placement") return { holder, name, job: "placement", scope: "nodes", ids: job.ids };
  if (job.kind === "icons") return { holder, name, job: "icons", scope: "nodes", ids: job.ids };
  return { holder, name, job: "icons", scope: "nodes", ids: [job.id] };
}

/** A lock the bridge holds for a placer: renewed while the agent works, released when it stops. */
interface Held {
  lockId: string;
  agentId?: string;
  request: LockRequest;
}

/**
 * Starts placer agents, one at a time per job key: a job whose last agent still runs is skipped
 * (the core announces what is still unplaced again later). Placers carry the label
 * `beads-graph.placer` and archive themselves when they finish.
 *
 * With `locks` (aim-fal.73), every job first takes its lock in the core: a refusal (another job holds an overlapping
 * scope) throws LockBusy and starts nothing. `tend` renews the locks of placers that still work and releases the rest.
 */
export class Placers {
  private readonly running = new Map<string, string>();
  /** The locks taken, by job key, while their agent starts. */
  private readonly pending = new Map<string, Held>();
  /** The locks of started placers, by lock ID. */
  private readonly held = new Map<string, Held>();

  /** `log` hears when the standing rules can't be used, and what happens to locks. */
  constructor(
    private readonly log: (message: string) => void = () => {},
    private readonly locks?: CoreLocks,
  ) {}

  /** Starts a placer for the job, or answers null when one for the same key still runs. */
  async dispatch(paseo: PaseoApi, settings: BridgeSettings, job: PlacerJob, where: Where): Promise<string | null> {
    const key = jobKey(job);
    const last = this.running.get(key);
    if (last && (await stillRuns(paseo, last))) return null;
    // Icons take the model of their own setting (aim-fal.46), in the same mode.
    const icon = job.kind === "icons" || job.kind === "redraw-icon";
    if (icon && !settings.iconProvider.trim()) throw new Error(NO_ICON_MODEL);
    const config = icon ? agentConfig({ ...settings, provider: settings.iconProvider }) : agentConfig(settings);
    // Read on every start (aim-fal.59), so an edit of the file applies to the next placer.
    let rules: string | null = null;
    // The standing rules are arranging preferences: an Auto-archive agent arranges nothing.
    if (!icon && job.kind !== "archive") {
      const read = await readStandingRules(settings.rulesFile);
      if (read.problem) this.log(read.problem);
      rules = read.text;
    }
    const options = {
      config,
      title: placerTitle(job),
      prompt: placerPrompt(job, rules),
      // A redraw also works on the project root (aim-fal.60): it shows as a session on the root's card and panel.
      labels: (job.kind === "redraw-icon" ? { [PLACER_LABEL]: key, [NODE_LABEL]: job.id } : { [PLACER_LABEL]: key }) as Record<string, string>,
      autoArchive: true,
    };
    const workspace = await workspaceFor(paseo, where, "Starting a placer");
    // The lock first: a refusal throws LockBusy before any agent starts.
    let lock: Held | null = null;
    const request = this.locks ? lockRequest(job, `pending:${key}:${Date.now().toString(36)}`) : null;
    if (this.locks && request) {
      lock = { lockId: (await this.locks.take(request)).id, request };
      this.pending.set(key, lock);
    }
    let id: string;
    try {
      id = (await workspace.agents.create(options)).id;
    } catch (error) {
      if (lock) {
        this.pending.delete(key);
        await this.locks!.release(lock.lockId).catch(() => {});
      }
      throw error;
    } finally {
      if (lock && this.pending.get(key) === lock) this.pending.delete(key);
    }
    this.running.set(key, id);
    if (lock) {
      // The hook usually handed it on before the agent launched (claim); else now.
      if (lock.agentId !== id) await this.handOn(lock, id);
      this.held.set(lock.lockId, lock);
    }
    return id;
  }

  /**
   * The agent of a job is about to launch (`agent.open.before`, with its job key from the placer label): its lock goes
   * to it before its first call. Nothing when no lock waits for that key.
   */
  async claim(key: string, agentId: string): Promise<void> {
    const lock = this.pending.get(key);
    if (!lock || lock.agentId) return;
    await this.handOn(lock, agentId);
  }

  private async handOn(lock: Held, agentId: string): Promise<void> {
    lock.agentId = agentId;
    lock.request = { ...lock.request, holder: agentId };
    try {
      if (!(await this.locks!.update(lock.lockId, agentId))) this.log(`lock ${lock.lockId} for ${agentId} was gone before it was handed on`);
    } catch (error) {
      this.log(`handing lock ${lock.lockId} to ${agentId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Renews the lock of every placer that still works, and releases the locks of those that stopped (finished,
   * failed, archived). A lock the core no longer has (it restarted, or the lease ran out) is taken again for the agent.
   * Answers whether a lock was released, so waiting placements can try again.
   */
  async tend(paseo: PaseoApi): Promise<boolean> {
    if (!this.locks) return false;
    let released = false;
    for (const [lockId, lock] of [...this.held]) {
      const agentId = lock.agentId;
      try {
        if (agentId && (await stillRuns(paseo, agentId))) {
          if (await this.locks.update(lockId)) continue;
          this.held.delete(lockId);
          try {
            const again = await this.locks.take(lock.request);
            this.held.set(again.id, { ...lock, lockId: again.id });
            this.log(`lock for ${agentId} taken again as ${again.id}`);
          } catch (error) {
            this.log(`lock for ${agentId} lost: ${error instanceof Error ? error.message : String(error)}`);
          }
          continue;
        }
        await this.locks.release(lockId);
        this.held.delete(lockId);
        released = true;
      } catch (error) {
        this.log(`tending lock ${lockId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return released;
  }

  /** The locks the bridge holds now, by lock ID and agent. */
  get locksHeld(): { lockId: string; agentId?: string }[] {
    return [...this.held.values()].map(({ lockId, agentId }) => ({ lockId, agentId }));
  }
}

async function stillRuns(paseo: PaseoApi, agentId: string): Promise<boolean> {
  try {
    const result = await paseo.agents.ref(agentId).refresh();
    const agent = result?.agent;
    return !!agent && !agent.archivedAt && agent.status !== "closed" && agent.status !== "error";
  } catch {
    return false; // gone: start a new one
  }
}

/** Parses a server-sent event stream as it arrives; calls `onEvent` for each event with its data. */
export class SseParser {
  private buffer = "";
  private event = "message";
  private data: string[] = [];

  constructor(private readonly onEvent: (event: string, data: string) => void) {}

  push(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).replace(/\r$/, "");
      this.buffer = this.buffer.slice(nl + 1);
      if (line === "") {
        if (this.data.length) this.onEvent(this.event, this.data.join("\n"));
        else if (this.event !== "message") this.onEvent(this.event, "");
        this.event = "message";
        this.data = [];
      } else if (line.startsWith(":")) {
        continue;
      } else {
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "event") this.event = value;
        else if (field === "data") this.data.push(value);
      }
    }
  }
}

/** What the core says about unplaced nodes: the IDs, and its workspace directory when known. */
export interface Batch {
  ids: string[];
  workspace?: string;
}

/**
 * Follows a core's unplaced nodes: what is unplaced when it connects (GET /api/placement), then
 * every `event: placement`. Reconnects after a lost stream, waiting longer each time up to a
 * minute. Returns the stop function.
 */
export function followPlacement(
  base: string,
  onBatch: (batch: Batch) => void,
  log: (message: string) => void = () => {},
  fetchImpl: typeof fetch = fetch,
): () => void {
  const stop = new AbortController();
  let workspace: string | undefined;
  (async () => {
    let wait = 2_000;
    while (!stop.signal.aborted) {
      try {
        const res = await fetchImpl(new URL("api/placement", base), { signal: stop.signal });
        if (!res.ok) throw new Error(`GET api/placement: ${res.status}`);
        const body = (await res.json()) as { unplaced?: unknown; workspace?: unknown };
        workspace = typeof body.workspace === "string" ? body.workspace : undefined;
        const ids = Array.isArray(body.unplaced) ? body.unplaced.filter((x): x is string => typeof x === "string") : [];
        if (ids.length) onBatch({ ids, workspace });
        const events = await fetchImpl(new URL("api/events", base), { signal: stop.signal });
        if (!events.ok || !events.body) throw new Error(`GET api/events: ${events.status}`);
        wait = 2_000;
        const parser = new SseParser((event, data) => {
          if (event !== "placement") return;
          try {
            const parsed = JSON.parse(data) as { ids?: unknown };
            const ids = Array.isArray(parsed.ids) ? parsed.ids.filter((x): x is string => typeof x === "string") : [];
            if (ids.length) onBatch({ ids, workspace });
          } catch {
            // not ours to fix: the next announcement comes
          }
        });
        const decoder = new TextDecoder();
        for await (const chunk of events.body as unknown as AsyncIterable<Uint8Array>) {
          parser.push(decoder.decode(chunk, { stream: true }));
        }
        log("the core's event stream ended; reconnecting");
      } catch (error) {
        if (stop.signal.aborted) return;
        log(`following placements: ${error instanceof Error ? error.message : String(error)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
      wait = Math.min(wait * 2, 60_000);
    }
  })();
  return () => stop.abort();
}

/**
 * Follows the core's `event: locks` (aim-fal.73): `onChange` after each, and once on every (re)connect, since a change
 * may have been missed meanwhile. Reconnects after a lost stream, waiting longer each time up to a minute. Returns the
 * stop function.
 */
export function followLocks(
  base: string,
  onChange: () => void,
  log: (message: string) => void = () => {},
  fetchImpl: typeof fetch = fetch,
): () => void {
  const stop = new AbortController();
  (async () => {
    let wait = 2_000;
    while (!stop.signal.aborted) {
      try {
        const events = await fetchImpl(new URL("api/events", base), { signal: stop.signal });
        if (!events.ok || !events.body) throw new Error(`GET api/events: ${events.status}`);
        wait = 2_000;
        onChange();
        const parser = new SseParser((event) => {
          if (event === "locks") onChange();
        });
        const decoder = new TextDecoder();
        for await (const chunk of events.body as unknown as AsyncIterable<Uint8Array>) {
          parser.push(decoder.decode(chunk, { stream: true }));
        }
      } catch (error) {
        if (stop.signal.aborted) return;
        log(`following locks: ${error instanceof Error ? error.message : String(error)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
      wait = Math.min(wait * 2, 60_000);
    }
  })();
  return () => stop.abort();
}
