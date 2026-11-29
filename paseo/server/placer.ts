import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { type BridgeSettings, PLACER_LABEL } from "../shared/contracts";
import { agentConfig, workspaceFor } from "./bridge";
import { iconPrompt, iconTitle } from "./icons";

type PaseoApi = PluginHandlerContext["paseo"];

/**
 * What a placer agent does (docs/contracts.md, sections 2 and 4): place the nodes the core
 * announced as unplaced, or reorder the layout of a scope (`everything`, `repo:<owner>/<name>`,
 * `idea:<id>`, the names the view uses for its cameras).
 */
export type PlacerJob = { kind: "placement"; ids: string[] } | { kind: "reorder"; scope: string } | { kind: "icons"; ids: string[] };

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

/** One placer at a time per job key: one for new nodes, one per reorder scope. */
export function jobKey(job: PlacerJob): string {
  return job.kind === "reorder" ? `reorder:${job.scope}` : job.kind;
}

/**
 * The title of a placer agent: `Placer` and what it places, so tabs and lists that cut titles
 * short still tell placers apart from sessions on nodes: `Placer (aim-fal)`, `Placer (owner/name)`,
 * `Placer (whole graph)`, `Placer (3 new nodes)`.
 */
export function placerTitle(job: PlacerJob): string {
  if (job.kind === "icons") return iconTitle(job.ids);
  if (job.kind === "placement") return `Placer (${job.ids.length === 1 ? job.ids[0] : `${job.ids.length} new nodes`})`;
  const scope = parseScope(job.scope);
  const what = !scope || scope.kind === "everything" ? "whole graph" : scope.kind === "repo" ? scope.repo : scope.id;
  return `Placer (${what})`;
}

/** The first prompt of a placer. The how is in the beads-graph MCP server's instructions. */
export function placerPrompt(job: PlacerJob): string {
  if (job.kind === "icons") return iconPrompt(job.ids);
  if (job.kind === "placement") {
    return [
      `New issues in the beads graph need a place in its layout: ${job.ids.join(", ")}.`,
      "Use the beads-graph MCP server and follow its instructions. Call layout_unplaced for the current list. For each node, read around its parent (layout_read), place it with layout_place, and check with layout_metrics until it reports no overlaps at those nodes. Use layout_render only when the numbers don't settle it.",
      "Leave every other node where it is, unless one has to move a little to make room in the same group. Don't change the issues themselves.",
      "You're done when layout_unplaced is empty.",
    ].join("\n\n");
  }
  const scope = parseScope(job.scope);
  const [what, selector] =
    !scope || scope.kind === "everything"
      ? ["the whole graph", `{"all": true}`]
      : scope.kind === "repo"
        ? [`the part of the graph that belongs to ${scope.repo}`, `{"repo": "${scope.repo}"}`]
        : [`${scope.id} and its descendants`, `{"subtree": "${scope.id}"}`];
  return [
    `Reorder the layout of ${what} in the beads graph, following the beads-graph MCP server's instructions. Fit the layout to the subject matter: work out the sections, pick a scheme from the catalogue in the instructions for each section, from its signals, and lay each section out in its scheme. Radial is one scheme among many. Rules for every scheme: blocks chains in one direction, decisions beside what they govern, no overlaps, as few crossing edges as you can.`,
    `First measure it: layout_metrics with ${selector}. Then layout_read with ${selector}, decide the sections and their schemes, and place section by section: layout_place for nodes, layout_move for whole sections. You may move every node of ${what}. Use layout_render only when the numbers don't settle it.`,
    `Place every node of ${what} that layout_unplaced lists, too: new nodes may wait in an area beside the graph until someone places them.`,
    `Leave nodes outside ${what} where they are, and don't change the issues themselves. At the end, measure again with the same selector. Report each section: its top node or its nodes, the scheme you chose and the reason for it. Then the overlaps and crossings before and after.`,
  ].join("\n\n");
}

/**
 * Starts placer agents, one at a time per job key: a job whose last agent still runs is skipped
 * (the core announces what is still unplaced again later). Placers carry the label
 * `beads-graph.placer` and archive themselves when they finish.
 */
export class Placers {
  private readonly running = new Map<string, string>();

  /** Starts a placer for the job, or answers null when one for the same key still runs. */
  async dispatch(paseo: PaseoApi, settings: BridgeSettings, job: PlacerJob, where: Where): Promise<string | null> {
    const key = jobKey(job);
    const last = this.running.get(key);
    if (last && (await stillRuns(paseo, last))) return null;
    // Icons take the small model of their own setting (aim-fal.46), in the same mode.
    const config = job.kind === "icons" ? agentConfig({ ...settings, provider: settings.iconProvider }) : agentConfig(settings);
    const options = {
      config,
      title: placerTitle(job),
      prompt: placerPrompt(job),
      labels: { [PLACER_LABEL]: key },
      autoArchive: true,
    };
    const workspace = await workspaceFor(paseo, where, "Starting a placer");
    const id = (await workspace.agents.create(options)).id;
    this.running.set(key, id);
    return id;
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
