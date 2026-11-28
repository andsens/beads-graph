// Where each node is drawn: the ideal layout, overridden by pins, animated from wherever it was.
import { easeInOut } from "./camera";
import { computeLayout, type IdealLayout, type Point } from "./layout";
import type { Model } from "./model";
import type { Layout, StoredPosition } from "./types";

const REFLOW_MS = 700;
const FADE_MS = 500;

export class Scene {
  model?: Model;
  ideal?: IdealLayout;
  /** What GET /api/layout returned, updated as nodes move and get pinned. */
  stored = new Map<string, StoredPosition>();
  /** Where each node is drawn right now. */
  pos = new Map<string, Point>();
  /** Opacity, for nodes that just appeared. */
  alpha = new Map<string, number>();
  private from = new Map<string, Point>();
  private born = new Map<string, number>();
  private animStart = 0;
  private animating = false;

  loadStored(layout: Layout): void {
    this.stored = new Map(Object.entries(layout.positions));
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
      changed ||= !had || had.x !== p.x || had.y !== p.y || had.pinned !== p.pinned;
      this.stored.set(id, { x: p.x, y: p.y, pinned: !!p.pinned });
    }
    if (!changed || !this.model) return false;
    // Animate from where things are drawn to where they now go; a node being dragged stays under the pointer.
    this.setModel(this.model);
    return true;
  }

  /** A new graph: compute the ideal layout and animate every node from where it is (or was) to where it goes. */
  setModel(model: Model, instant = false): void {
    const prev = this.pos;
    this.version++;
    this.model = model;
    this.ideal = computeLayout(model);
    const now = performance.now();
    this.from = new Map();
    this.pos = new Map();
    this.born = new Map();
    // Parents and governors first, so a newcomer can start at its parent's start.
    const ids = this.drawOrder();
    for (const id of ids) {
      const m = model.nodes.get(id)!;
      let start = prev.get(id) ?? this.storedPoint(id);
      if (!start) {
        const anchor = m.satelliteOf ?? m.parent;
        start = (anchor && this.from.get(anchor)) || this.target(id, this.from);
        if (!instant) this.born.set(id, now);
      }
      this.from.set(id, { ...start });
      this.pos.set(id, { ...start });
    }
    // Nothing moves and nothing is new (a graph event that changed text or state only): no reflow, one redraw.
    let moves = this.born.size > 0;
    if (!moves && !instant) {
      for (const [id, f] of this.from) {
        const t = this.target(id, this.from);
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
    this.active = out.filter((id) => m.nodes.get(id)!.visual === "active");
    return out;
  }

  private orderOf?: Model;
  private order: string[] = [];
  private active: string[] = [];

  /** In-progress nodes: the ones that breathe. */
  activeIds(): string[] {
    this.drawOrder();
    return this.active;
  }

  private storedPoint(id: string): Point | undefined {
    const s = this.stored.get(id);
    return s && Number.isFinite(s.x) && Number.isFinite(s.y) ? { x: s.x, y: s.y } : undefined;
  }

  /** Where a node is headed: its pin, or its ideal place (a satellite: around its governor as drawn in `at`). */
  target(id: string, at: Map<string, Point> = this.pos): Point {
    const s = this.stored.get(id);
    if (s?.pinned) return { x: s.x, y: s.y };
    const m = this.model!.nodes.get(id)!;
    if (m.satelliteOf) {
      const g = at.get(m.satelliteOf) ?? this.ideal!.positions.get(m.satelliteOf) ?? { x: 0, y: 0 };
      const o = this.ideal!.satellites.get(id)!;
      return { x: g.x + o.x, y: g.y + o.y };
    }
    const p = this.ideal!.positions.get(id)!;
    // A system follows its sun: a pinned sun takes its unpinned planets along.
    const rs = m.root !== id ? this.stored.get(m.root) : undefined;
    if (rs?.pinned) {
      const r = this.ideal!.positions.get(m.root)!;
      return { x: p.x + rs.x - r.x, y: p.y + rs.y - r.y };
    }
    return { ...p };
  }

  /** Bumped whenever a drawn position changes, for caches of what positions draw (the minimap). */
  version = 0;

  /** Where a node comes to rest once the reflow is over: like target(), but a satellite goes round where its
   *  governor will rest, not where the governor is drawn now (for framing the camera during a reflow). */
  restingTarget(id: string): Point {
    const m = this.model!.nodes.get(id)!;
    const s = this.stored.get(id);
    if (m.satelliteOf && !s?.pinned) {
      const g = this.restingTarget(m.satelliteOf);
      const o = this.ideal!.satellites.get(id)!;
      return { x: g.x + o.x, y: g.y + o.y };
    }
    return this.target(id);
  }

  /** Advances the reflow; true while something still moves. */
  step(now: number): boolean {
    if (!this.model || !this.animating) return false;
    this.version++;
    const t = Math.min(1, (now - this.animStart) / REFLOW_MS);
    const e = easeInOut(t);
    for (const id of this.drawOrder()) {
      if (this.dragging === id) continue;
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
      this.onSettled?.();
    }
    return true;
  }

  get busy(): boolean {
    return this.animating;
  }

  onSettled?: () => void;

  // Dragging pins a node where it is dropped (aim-rw0: pinned only when dragged).
  dragging?: string;

  dragTo(id: string, p: Point): void {
    this.version++;
    this.dragging = id;
    this.pos.set(id, p);
    // Satellites of the dragged node follow it.
    const m = this.model?.nodes.get(id);
    for (const s of m?.satellites ?? []) if (!this.stored.get(s)?.pinned) this.pos.set(s, this.target(s));
    if (m && !m.parent && m.children.length) {
      const prev = this.stored.get(id);
      this.stored.set(id, { x: p.x, y: p.y, pinned: true });
      for (const n of this.drawOrder()) if (n !== id && this.model!.nodes.get(n)!.root === id && !this.stored.get(n)?.pinned) this.pos.set(n, this.target(n));
      if (!prev) this.stored.delete(id);
      else this.stored.set(id, prev);
    }
  }

  endDrag(): void {
    const id = this.dragging;
    if (!id) return;
    const p = this.pos.get(id)!;
    this.stored.set(id, { x: p.x, y: p.y, pinned: true });
    this.dragging = undefined;
    this.onSettled?.();
  }

  /** Tidy a subtree by hand: drop the pins in it and reflow it to its ideal place. */
  tidy(id: string): void {
    const m = this.model;
    if (!m) return;
    const visit = (n: string) => {
      const s = this.stored.get(n);
      if (s) s.pinned = false;
      const mn = m.nodes.get(n)!;
      mn.children.forEach(visit);
      mn.satellites.forEach(visit);
    };
    visit(id);
    this.setModel(m);
  }

  /** The positions to PUT: every node where it rests, pins kept. */
  snapshot(): Layout {
    const positions: Record<string, StoredPosition> = {};
    // Keep what the store knows about nodes outside this graph (another scope's), replace the rest.
    for (const [id, s] of this.stored) positions[id] = s;
    for (const id of this.drawOrder()) {
      const p = this.target(id);
      const pinned = this.stored.get(id)?.pinned ?? false;
      positions[id] = { x: round(p.x), y: round(p.y), pinned };
    }
    for (const [id, s] of Object.entries(positions)) this.stored.set(id, s);
    return { positions };
  }

  bounds(ids?: Iterable<string>): [number, number, number, number] | undefined {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const id of ids ?? this.pos.keys()) {
      const p = this.pos.get(id);
      if (!p || this.model?.nodes.get(id)?.hidden) continue;
      x0 = Math.min(x0, p.x);
      y0 = Math.min(y0, p.y);
      x1 = Math.max(x1, p.x);
      y1 = Math.max(y1, p.y);
    }
    return Number.isFinite(x0) ? [x0, y0, x1, y1] : undefined;
  }

  /** Bounds of where everything is headed, for framing before the reflow ends. */
  targetBounds(ids?: Iterable<string>): [number, number, number, number] | undefined {
    if (!this.model) return undefined;
    const pts = new Map<string, Point>();
    for (const id of this.drawOrder()) pts.set(id, this.target(id, pts));
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const id of ids ?? pts.keys()) {
      const p = pts.get(id);
      if (!p || this.model.nodes.get(id)?.hidden) continue;
      x0 = Math.min(x0, p.x);
      y0 = Math.min(y0, p.y);
      x1 = Math.max(x1, p.x);
      y1 = Math.max(y1, p.y);
    }
    return Number.isFinite(x0) ? [x0, y0, x1, y1] : undefined;
  }
}

function round(v: number): number {
  return Math.round(v * 10) / 10;
}
