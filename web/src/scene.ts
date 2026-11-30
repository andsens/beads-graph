// Where each node is drawn: its stored position (aim-fal.21: no computed layout), animated from wherever it was.
import { easeInOut } from "./camera";
import { collapsedSize } from "./boxes";
import { fallbackSpot, type Point } from "./layout";
import type { Model } from "./model";
import type { Base, Layout, Section, StoredPosition, Waypoint } from "./types";

const REFLOW_MS = 700;
const FADE_MS = 500;

export class Scene {
  model?: Model;
  /** What GET /api/layout returned, kept current by layout events. */
  stored = new Map<string, StoredPosition>();
  /** Where each node is drawn right now. */
  pos = new Map<string, Point>();
  /** The sections placers defined (aim-fal.44), framed around their nodes wherever those are drawn. */
  sections: Section[] = [];
  /** The project bases (aim-fal.46), from the core; their roots are drawn as the base, not as a box. */
  bases: Base[] = [];
  /** The roots drawn as their base now, not as a box: those with a base that isn't collapsed. Every check of "is this
   *  root drawn as a node" goes by this set (aim-fal.70). Until the first bases come, every project root (a top node
   *  some node names as its parent, as the core decides it) is in it, and draws as nothing until its base comes. */
  baseIds = new Set<string>();
  /** The first answer of GET /api/bases has come (setBases). */
  basesKnown = false;
  /** The project icons, decoded, by root ID. */
  icons = new Map<string, HTMLImageElement>();
  /** The base colours chosen with the icons, `#rrggbb`, by root ID. */
  baseColors = new Map<string, string>();
  /** The accent colours chosen with them, `#rrggbb`, by root ID (Anders, 2026-11-30); icons drawn before have none. */
  baseAccents = new Map<string, string>();

  /** Collapsed ideas opened for now by a fly-to into them (aim-fal.55), by root ID; they fold back once something
   *  outside them is selected. */
  opened = new Set<string>();
  /** Ideas the core collapsed that were expanded with the button on their card: they stay open. */
  private held = new Set<string>();
  /** Ideas collapsed with the button on their card, also projects with open issues (Anders, 2026-11-30). Kept in
   *  this view only, like `opened`. */
  private manual = new Set<string>();
  /** Where the root of a collapsed idea that isn't open is drawn: the centre of its collapsed node. */
  private folds = new Map<string, Point>();

  setBases(list: Base[]): void {
    this.bases = list;
    this.basesKnown = true;
    this.applyFolds();
  }

  /** The base of a root drawn as its base, if its outline has come. */
  baseOf(id: string): Base | undefined {
    return this.baseIds.has(id) ? this.bases.find((b) => b.id === id) : undefined;
  }

  /** The bounds of a root drawn as its base, in layout units: its outline's, or until the bases come, those of the
   *  boxes of its tree where they are headed. None for any other node. */
  baseBounds(id: string): { x0: number; y0: number; x1: number; y1: number } | undefined {
    if (!this.baseIds.has(id)) return undefined;
    const b = this.bases.find((x) => x.id === id);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const add = (x: number, y: number, hw = 0, hh = 0) => {
      x0 = Math.min(x0, x - hw);
      y0 = Math.min(y0, y - hh);
      x1 = Math.max(x1, x + hw);
      y1 = Math.max(y1, y + hh);
    };
    if (b) for (const [x, y] of b.outline) add(x, y);
    else if (this.model) {
      const visit = (n: string) => {
        const m = this.model!.nodes.get(n);
        if (!m) return;
        if (n !== id) {
          const p = this.target(n);
          add(p.x, p.y, 40, 20);
        }
        m.children.forEach(visit);
        m.satellites.forEach(visit);
      };
      visit(id);
    }
    return Number.isFinite(x0) ? { x0, y0, x1, y1 } : undefined;
  }

  /** The collapsed node of a base: the core's for an idea it collapsed; for one collapsed by hand the same thing
   *  worked out here, in the middle of the outline (which runs the same distance round the outlines of its nodes as
   *  the core's spot is in the middle of), at the size the core gives a collapsed idea. */
  private foldOf(b: Base): { x: number; y: number; width: number; height: number } | undefined {
    if (b.collapsed) return b.collapsed;
    if (!b.outline.length) return undefined;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of b.outline) {
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x);
      y1 = Math.max(y1, y);
    }
    return { x: Math.round((x0 + x1) / 2), y: Math.round((y0 + y1) / 2), ...collapsedSize(this.model?.nodes.get(b.id)?.node.title ?? b.title) };
  }

  /** Whether the idea of this root shows as one node now. */
  isFolded(root: string): boolean {
    return this.folds.has(root);
  }

  /** Works out from the bases which ideas show collapsed (aim-fal.55): those the core says are collapsed, unless
   *  expanded with their card button, and those collapsed with it; either unless a fly-to opened them for now. Their
   *  roots are drawn as one node at the collapsed spot instead of as a base, the nodes on them not at all; their
   *  stored positions stay as they are, so an idea that opens shows exactly as it was. */
  applyFolds(model = this.model): void {
    const folds = new Map<string, Point>();
    const sizes = new Map<string, { w: number; h: number }>();
    const baseIds = new Set<string>();
    const collapsed = new Set<string>();
    const present = new Set<string>();
    for (const b of this.bases) {
      present.add(b.id);
      if (b.collapsed) collapsed.add(b.id);
      const folded = !this.opened.has(b.id) && (this.manual.has(b.id) || (!!b.collapsed && !this.held.has(b.id)));
      const f = folded && model?.nodes.has(b.id) ? this.foldOf(b) : undefined;
      if (f) {
        folds.set(b.id, { x: f.x, y: f.y });
        sizes.set(b.id, { w: f.width, h: f.height });
      } else baseIds.add(b.id);
    }
    // An idea the core no longer collapses (a new open issue in it) stays open on its own: what opened it for now or
    // held it open is dropped. One collapsed by hand stays collapsed while it has a base.
    for (const id of [...this.opened]) if (!collapsed.has(id) && !this.manual.has(id)) this.opened.delete(id);
    for (const id of [...this.held]) if (!collapsed.has(id)) this.held.delete(id);
    for (const id of [...this.manual]) if (!present.has(id)) this.manual.delete(id);
    // Before the first bases: every project root is drawn as its base, which isn't there yet; never as a box.
    if (!this.basesKnown && model) for (const m of model.nodes.values()) if (!m.parent && m.named) baseIds.add(m.node.id);
    this.baseIds = baseIds;
    this.folds = folds;
    if (!model) return;
    for (const m of model.nodes.values()) {
      const root = folds.has(m.root) ? m.root : undefined;
      m.foldedInto = root && root !== m.node.id ? root : undefined;
      m.collapsed = root === m.node.id ? sizes.get(root) : undefined;
    }
    // The root of a collapsed idea jumps to its spot (and back to its stored one when it opens): it isn't drawn as a
    // node while its base is.
    if (model === this.model) {
      for (const b of this.bases) if (model.nodes.has(b.id) && this.pos.has(b.id)) this.pos.set(b.id, this.target(b.id));
      this.version++;
    }
  }

  /** Opens a collapsed idea for now (a fly-to into it), or folds it back (aim-fal.55). True when that changed
   *  anything. */
  setOpened(root: string, open: boolean): boolean {
    if (this.opened.has(root) === open) return false;
    if (open && !this.isFolded(root)) return false;
    if (open) this.opened.add(root);
    else this.opened.delete(root);
    this.applyFolds();
    return true;
  }

  /** The collapse and expand button on a project card (Anders, 2026-11-30): collapses the idea into one node, also a
   *  project with open issues, or expands it, until the button is pressed again. True when that changed anything. */
  setCollapsed(root: string, collapse: boolean): boolean {
    const b = this.bases.find((x) => x.id === root);
    if (!b || this.isFolded(root) === collapse) return false;
    this.opened.delete(root);
    if (collapse) {
      this.held.delete(root);
      if (!b.collapsed) this.manual.add(root);
    } else {
      this.manual.delete(root);
      if (b.collapsed) this.held.add(root);
    }
    this.applyFolds();
    return true;
  }

  /** Opacity, for nodes that just appeared. */
  alpha = new Map<string, number>();
  /** Spots for nodes without a stored position, by the fallback rule, until the core's arrive. */
  private fallback = new Map<string, Point>();
  private from = new Map<string, Point>();
  private born = new Map<string, number>();
  private animStart = 0;
  private animating = false;

  /** Edge routes (aim-fal.23): `"<from> <to>"` to the waypoints between the ends, kept current by layout events. */
  routes = new Map<string, Point[]>();

  loadStored(layout: Layout): void {
    this.stored = new Map(Object.entries(layout.positions));
    this.routes = new Map();
    this.applyRoutes(layout.routes ?? {});
  }

  /** Routes from the core: set, or dropped (`null`, or no waypoints). True when one changed. */
  applyRoutes(routes: Record<string, Waypoint[] | null>, replace = false): boolean {
    let changed = replace && this.routes.size > 0;
    if (replace) this.routes = new Map();
    for (const [key, via] of Object.entries(routes)) {
      const pts = Array.isArray(via) ? via.filter((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y)).map((p) => ({ x: p.x, y: p.y })) : [];
      const had = this.routes.get(key);
      if (!pts.length) {
        changed ||= had !== undefined;
        this.routes.delete(key);
        continue;
      }
      changed ||= !had || had.length !== pts.length || had.some((p, i) => p.x !== pts[i]!.x || p.y !== pts[i]!.y);
      this.routes.set(key, pts);
    }
    if (changed) this.version++;
    return changed;
  }

  /** A layout change from the core (an agent placed nodes, another tab moved them): keep it, and move what it
   *  touches there. False when nothing drawn moves. */
  applyStored(positions: Record<string, StoredPosition | null>, replace = false): boolean {
    if (replace) this.stored = new Map();
    let changed = replace;
    for (const [id, p] of Object.entries(positions)) {
      const had = this.stored.get(id);
      if (p === null) {
        changed ||= had !== undefined;
        this.stored.delete(id);
        continue;
      }
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      changed ||= !had || had.x !== p.x || had.y !== p.y || had.pinned !== p.pinned || !!had.auto !== !!p.auto;
      this.stored.set(id, p.auto ? { x: p.x, y: p.y, pinned: !!p.pinned, auto: true } : { x: p.x, y: p.y, pinned: !!p.pinned });
    }
    if (!changed || !this.model) return false;
    // Animate from where things are drawn to where they now go.
    this.setModel(this.model);
    return true;
  }

  /** A new graph or new positions: animate every node from where it is (or was) to where it goes. */
  setModel(model: Model, instant = false): void {
    const prev = this.pos;
    this.version++;
    this.applyFolds(model);
    this.model = model;
    const now = performance.now();
    this.from = new Map();
    this.pos = new Map();
    this.born = new Map();
    // Parents and governors first, so a newcomer can start at its anchor and fall back beside it.
    const ids = this.drawOrder();
    const fallback = new Map<string, Point>();
    for (const id of ids) {
      if (this.storedPoint(id)) continue;
      const m = model.nodes.get(id)!;
      const anchor = m.satelliteOf ?? m.parent;
      const at = anchor ? (this.storedPoint(anchor) ?? fallback.get(anchor)) : undefined;
      fallback.set(id, this.fallback.get(id) ?? fallbackSpot(id, at));
    }
    this.fallback = fallback;
    for (const id of ids) {
      const m = model.nodes.get(id)!;
      // A node with a place of its own shows at once, on the first load too: only a newcomer fades in. A fade needs
      // frames to finish. One of two candidate causes of the graph showing blank in Paseo (aim-fal.21, not
      // reproduced): a fade that got too few frames, or a canvas the browser lost (see the redraws in main.ts).
      let start = prev.get(id) ?? this.storedPoint(id);
      if (!start) {
        const anchor = m.satelliteOf ?? m.parent;
        start = (anchor && this.from.get(anchor)) || this.target(id);
        if (!instant) this.born.set(id, now);
      } else this.alpha.set(id, 1);
      this.from.set(id, { ...start });
      this.pos.set(id, { ...start });
    }
    // Nothing moves and nothing is new (a graph event that changed text or state only): no reflow, one redraw.
    let moves = this.born.size > 0;
    if (!moves && !instant) {
      for (const [id, f] of this.from) {
        const t = this.target(id);
        if (Math.abs(t.x - f.x) > 0.5 || Math.abs(t.y - f.y) > 0.5) {
          moves = true;
          break;
        }
      }
    }
    if (!moves) {
      for (const id of ids) this.pos.set(id, this.target(id));
      for (const id of ids) this.alpha.set(id, 1);
      this.animating = false;
      return;
    }
    this.animStart = instant ? now - REFLOW_MS : now;
    this.animating = true;
    this.step(now);
  }

  /** Nodes in an order where every parent and governor comes before its children and satellites. */
  drawOrder(): string[] {
    const m = this.model;
    if (!m) return [];
    if (this.orderOf === m) return this.order;
    const out: string[] = [];
    const visit = (id: string) => {
      out.push(id);
      const n = m.nodes.get(id)!;
      for (const c of n.children) visit(c);
      for (const s of n.satellites) visit(s);
    };
    for (const r of m.roots) visit(r);
    this.orderOf = m;
    this.order = out;
    return out;
  }

  private orderOf?: Model;
  private order: string[] = [];

  private storedPoint(id: string): Point | undefined {
    const s = this.stored.get(id);
    return s && Number.isFinite(s.x) && Number.isFinite(s.y) ? { x: s.x, y: s.y } : undefined;
  }

  /** What focusOn frames for a node, in layout units. A project root drawn as its base: the whole base, since its
   *  own stored position is where the hidden root was left, often beside its tree or off it (aim-fal.79). Any other
   *  node: centred on itself, wide enough to take in its subtree and decisions. */
  focusFrame(id: string): { x0: number; y0: number; x1: number; y1: number } | undefined {
    if (!this.model?.nodes.has(id)) return undefined;
    const bb = this.baseBounds(id);
    if (bb) return bb;
    const ids: string[] = [];
    const visit = (n: string) => {
      ids.push(n);
      const mn = this.model!.nodes.get(n)!;
      mn.children.forEach(visit);
      mn.satellites.forEach(visit);
    };
    visit(id);
    const b = this.targetBounds(ids)!;
    const p = this.target(id);
    const hw = Math.max(p.x - b[0], b[2] - p.x, 120);
    const hh = Math.max(p.y - b[1], b[3] - p.y, 120);
    return { x0: p.x - hw, y0: p.y - hh, x1: p.x + hw, y1: p.y + hh };
  }

  /** Where a node rests: its stored position, else its fallback spot. */
  target(id: string): Point {
    return this.folds.get(id) ?? this.storedPoint(id) ?? this.fallback.get(id) ?? { x: 0, y: 0 };
  }

  /** Bumped whenever a drawn position changes, for caches of what positions draw (the minimap). */
  version = 0;

  /** Advances the reflow; true while something still moves. */
  step(now: number): boolean {
    if (!this.model || !this.animating) return false;
    this.version++;
    const t = Math.min(1, (now - this.animStart) / REFLOW_MS);
    const e = easeInOut(t);
    for (const id of this.drawOrder()) {
      const f = this.from.get(id)!;
      const to = this.target(id);
      this.pos.set(id, { x: f.x + (to.x - f.x) * e, y: f.y + (to.y - f.y) * e });
      const b = this.born.get(id);
      this.alpha.set(id, b === undefined ? 1 : Math.min(1, (now - b) / FADE_MS));
    }
    let fading = false;
    for (const b of this.born.values()) if (now - b < FADE_MS) fading = true;
    if (t >= 1 && !fading) {
      this.animating = false;
    }
    return true;
  }

  get busy(): boolean {
    return this.animating;
  }

  /** Bounds of the nodes in scope (of `ids`, else all); all of them when none is in scope. */
  bounds(ids?: Iterable<string>): [number, number, number, number] | undefined {
    return boxOf(this.pos, ids, this.model) ?? boxOf(this.pos, ids);
  }

  /** Bounds of where the nodes in scope are headed, for framing before the reflow ends; all when none is in scope. */
  targetBounds(ids?: Iterable<string>): [number, number, number, number] | undefined {
    if (!this.model) return undefined;
    const pts = new Map<string, Point>();
    for (const id of this.drawOrder()) pts.set(id, this.target(id));
    return boxOf(pts, ids, this.model) ?? boxOf(pts, ids);
  }
}

/** The box around `points` (of `ids`, else all); with `model`, the nodes in scope only. */
function boxOf(points: Map<string, Point>, ids?: Iterable<string>, model?: Model): [number, number, number, number] | undefined {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const id of ids ?? points.keys()) {
    const p = points.get(id);
    if (!p || model?.nodes.get(id)?.dim) continue;
    x0 = Math.min(x0, p.x);
    y0 = Math.min(y0, p.y);
    x1 = Math.max(x1, p.x);
    y1 = Math.max(y1, p.y);
  }
  return Number.isFinite(x0) ? [x0, y0, x1, y1] : undefined;
}
