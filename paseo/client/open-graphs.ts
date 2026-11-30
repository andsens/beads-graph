/**
 * The graph views mounted in this window, so a chat link can fly one that is already open instead of
 * opening the screen (aim-fal.5). Plugin client code runs once per app window, so this registry only
 * ever holds the views of the window the link was clicked in.
 */

export interface GraphTarget {
  /** A workspace panel (the graph beside a chat) or the full screen. */
  readonly kind: "panel" | "screen";
  /** The workspace of a panel. */
  readonly workspaceId?: string;
  /** True while the view is on screen: its tab is the active one of its pane, its workspace the current one. */
  shown(): boolean;
  /** Flies the view to the node and opens it there (host focus; waits for the view to be ready). */
  focus(nodeId: string): void;
}

export interface GraphRegistration {
  /** Marks the view as the most recently used (a click into it). */
  used(): void;
  remove(): void;
}

/** What `fly` did, to say so. */
export type FlyOutcome =
  | { kind: "flew"; target: GraphTarget }
  | { kind: "revealed"; target: GraphTarget }
  | { kind: "none" };

/** A pending fly to a panel that is being revealed and may mount anew, for this long. */
const PENDING_MS = 10_000;

export class OpenGraphs {
  private readonly entries = new Map<number, { target: GraphTarget; used: number }>();
  private readonly pending = new Map<string, { nodeId: string; until: number }>();
  private nextId = 0;
  private clock = 0;

  constructor(private readonly now: () => number = () => Date.now()) {}

  add(target: GraphTarget): GraphRegistration {
    const id = this.nextId++;
    const entry = { target, used: ++this.clock };
    this.entries.set(id, entry);
    // A panel revealed for a link that mounted anew (its workspace was not mounted): it takes the fly.
    const key = keyOf(target);
    const waiting = key ? this.pending.get(key) : undefined;
    if (key && waiting) {
      this.pending.delete(key);
      if (waiting.until >= this.now()) target.focus(waiting.nodeId);
    }
    return {
      used: () => {
        entry.used = ++this.clock;
      },
      remove: () => {
        this.entries.delete(id);
      },
    };
  }

  /**
   * The view a chat link flies: of the views on screen the most recently used (the graph beside the
   * chat), else the most recently used panel, which needs revealing. Null when no graph is open, or only
   * screens that are off screen (navigating there is opening the screen anyway).
   */
  pick(): { target: GraphTarget; shown: boolean } | null {
    const byUse = [...this.entries.values()].sort((a, b) => b.used - a.used);
    const shown = byUse.find((e) => e.target.shown());
    if (shown) return { target: shown.target, shown: true };
    const panel = byUse.find((e) => e.target.kind === "panel" && e.target.workspaceId);
    return panel ? { target: panel.target, shown: false } : null;
  }

  /**
   * Flies an open graph to the node. A panel that is off screen is revealed first with `reveal` (it
   * opens its workspace on that tab); the fly waits for the view, and goes to the panel that mounts in
   * its place if revealing remounts it. Says what it did; `none` leaves the link to the caller.
   */
  fly(nodeId: string, reveal: (target: GraphTarget) => void): FlyOutcome {
    const picked = this.pick();
    if (!picked) return { kind: "none" };
    const { target } = picked;
    this.touch(target);
    if (picked.shown) {
      target.focus(nodeId);
      return { kind: "flew", target };
    }
    this.pending.set(keyOf(target)!, { nodeId, until: this.now() + PENDING_MS });
    reveal(target);
    target.focus(nodeId);
    return { kind: "revealed", target };
  }

  private touch(target: GraphTarget): void {
    for (const entry of this.entries.values()) if (entry.target === target) entry.used = ++this.clock;
  }
}

function keyOf(target: GraphTarget): string | null {
  return target.kind === "panel" && target.workspaceId ? `panel:${target.workspaceId}` : null;
}

export interface ShowNodeHandlers {
  /** Opens the graph panel of a workspace (reveals a panel that is off screen). */
  openPanel(workspaceId: string): void;
  /** Opens the graph screen on the node. */
  openScreen(nodeId: string): void;
}

/**
 * Shows a node on the graph, the way a chat link does (aim-fal.5): flies the graph already open in
 * this window to it, revealing a panel that is off screen, else opens the graph screen on it. Either
 * way the node's side panel opens on arrival (the view's fly-to and deep link both open it).
 */
export function showNode(graphs: OpenGraphs, nodeId: string, handlers: ShowNodeHandlers): FlyOutcome {
  const outcome = graphs.fly(nodeId, (target) => {
    if (target.workspaceId) handlers.openPanel(target.workspaceId);
  });
  if (outcome.kind === "none") handlers.openScreen(nodeId);
  return outcome;
}

/** The registry of this window. */
export const openGraphs = new OpenGraphs();
