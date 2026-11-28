// The radial layout of aim-rw0, as a pure function of the model.
//
// - Radius is dependency depth (ModelNode.ring) times RING; done subtrees compact towards the core.
// - Each subtree owns an angular sector of its parent's. A sector is sized by its capacity, which is the
//   subtree's size plus slack, rounded up to a step of CAP_STEPS. A new child lands in the parent's slack;
//   only when a capacity crosses a step does the sector grow, and then only it and its later siblings move
//   (local rebalancing). Children keep the order of the graph JSON; where in its sector a subtree starts
//   (and so where its slack sits) comes from a hash of its ID, as does the starting angle of each sun.
// - A deterministic offset from a hash of the issue ID on both axes keeps the picture irregular enough to
//   remember.
// - Decisions orbit the node they govern; with several suns (the everything scope) the suns are packed
//   along a spiral in graph order, so a new sun never moves an earlier one.
import { unit } from "./hash";
import type { Model, ModelNode } from "./model";

export const RING = 150;
const DONE_COMPACTION = 0.45;
const SLACK = 1.3;
const CAP_STEPS = [1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512, 768, 1024];
const RADIAL_JITTER = 0.28 * RING;
const MAX_ANGLE_JITTER = 0.3;
const SAT_BASE = 30;
const SAT_STEP = 10;
const GOLDEN = Math.PI * (3 - Math.sqrt(5));
const SUN_MARGIN = 40;

export interface Point {
  x: number;
  y: number;
}

export interface Sun {
  id: string;
  x: number;
  y: number;
  extent: number;
}

export interface IdealLayout {
  /** Absolute ideal positions of every node that isn't a satellite. */
  positions: Map<string, Point>;
  /** Offsets of satellites from the node they orbit. */
  satellites: Map<string, Point>;
  suns: Sun[];
  /** Angle of each node from its sun, for drawing edges along the sector. */
  sectors: Map<string, { start: number; width: number }>;
}

function quantise(x: number): number {
  for (const s of CAP_STEPS) if (s >= x) return s;
  return Math.pow(2, Math.ceil(Math.log2(x)));
}

export function satelliteOffset(gov: string, k: number): Point {
  const a = unit(gov, 7) * 2 * Math.PI + k * GOLDEN;
  const r = SAT_BASE + SAT_STEP * Math.sqrt(k);
  return { x: Math.cos(a) * r, y: Math.sin(a) * r };
}

export function computeLayout(model: Model): IdealLayout {
  const { nodes } = model;
  const get = (id: string): ModelNode => nodes.get(id)!;

  const caps = new Map<string, number>();
  const cap = (id: string): number => {
    const m = get(id);
    let sum = 0;
    for (const c of m.children) sum += cap(c);
    const v = m.children.length === 0 ? 1 : quantise(sum * SLACK);
    caps.set(id, v);
    return v;
  };

  const rel = new Map<string, Point>(); // relative to the sun
  const sectors = new Map<string, { start: number; width: number }>();
  const satellites = new Map<string, Point>();
  const extents = new Map<string, number>();

  const place = (id: string, start: number, width: number, baseR: number, root: string) => {
    const m = get(id);
    sectors.set(id, { start, width });
    if (id === root) {
      rel.set(id, { x: 0, y: 0 });
    } else {
      const jitterA = Math.max(-MAX_ANGLE_JITTER, Math.min(MAX_ANGLE_JITTER, (unit(id, 1) - 0.5) * width * 0.5));
      const a = start + width / 2 + jitterA;
      const r = baseR + (unit(id, 2) - 0.5) * RADIAL_JITTER * (m.doneSubtree ? DONE_COMPACTION : 1);
      rel.set(id, { x: Math.cos(a) * r, y: Math.sin(a) * r });
    }
    const p = rel.get(id)!;
    let reach = Math.hypot(p.x, p.y);
    m.satellites.forEach((s, k) => {
      const o = satelliteOffset(id, k);
      satellites.set(s, o);
      reach = Math.max(reach, Math.hypot(p.x + o.x, p.y + o.y));
    });
    extents.set(root, Math.max(extents.get(root) ?? 0, reach));

    // Children start at an angle of their own: the sector is rotated by a hashed fraction, cyclically, so the
    // slack isn't always on the same side. A child that would straddle the end of the sector wraps whole.
    const total = caps.get(id)!;
    let cum = unit(id, 4) * width;
    for (const c of m.children) {
      const cm = get(c);
      const w = (width * caps.get(c)!) / total;
      if (cum >= width - 1e-9 || cum + w > width + 1e-9) cum = cum >= width - 1e-9 ? cum - width : 0;
      const step = RING * (cm.ring - m.ring) * (cm.doneSubtree ? DONE_COMPACTION : 1);
      place(c, start + cum, w, baseR + step, root);
      cum += w;
    }
  };

  for (const r of model.roots) {
    cap(r);
    place(r, unit(r, 3) * 2 * Math.PI, 2 * Math.PI, 0, r);
  }

  const suns = packSuns(model.roots.map((id) => ({ id, extent: quantiseExtent((extents.get(id) ?? 0) + SUN_MARGIN) })));
  const sunAt = new Map(suns.map((s) => [s.id, s]));
  const positions = new Map<string, Point>();
  for (const [id, p] of rel) {
    const s = sunAt.get(get(id).root)!;
    positions.set(id, { x: s.x + p.x, y: s.y + p.y });
  }
  return { positions, satellites, suns, sectors };
}

function quantiseExtent(e: number): number {
  const base = 50;
  if (e <= base) return base;
  return base * Math.pow(1.25, Math.ceil(Math.log(e / base) / Math.log(1.25)));
}

// Sun packing. Each sun takes the first point of one fixed Archimedean spiral (out from the origin) where it
// overlaps no sun placed before it. The points are computed once and shared, the overlap test asks a grid instead
// of every placed sun, and while the first suns keep their IDs and extents their places are reused from the last
// run: the same places as a plain scan, at a fraction of the cost (aim-fal.16).
const spiral: number[] = [];
let spiralTheta = 0;

function spiralPoint(i: number): number {
  while (spiral.length / 2 <= i) {
    const r = (spiralTheta / (2 * Math.PI)) * 60;
    spiral.push(Math.cos(spiralTheta) * r, Math.sin(spiralTheta) * r);
    spiralTheta += Math.min(0.5, 20 / Math.max(r, 1));
  }
  return i * 2;
}

const CELL = 128;

class SunGrid {
  private cells = new Map<number, Sun[]>();

  private key(cx: number, cy: number): number {
    return (cx + 32768) * 65536 + (cy + 32768);
  }

  add(s: Sun): void {
    const x0 = Math.floor((s.x - s.extent) / CELL), x1 = Math.floor((s.x + s.extent) / CELL);
    const y0 = Math.floor((s.y - s.extent) / CELL), y1 = Math.floor((s.y + s.extent) / CELL);
    for (let cx = x0; cx <= x1; cx++)
      for (let cy = y0; cy <= y1; cy++) {
        const k = this.key(cx, cy);
        const l = this.cells.get(k);
        if (l) l.push(s);
        else this.cells.set(k, [s]);
      }
  }

  /** Whether a sun of this extent at (x, y) would overlap one already placed. */
  overlaps(x: number, y: number, extent: number): boolean {
    const x0 = Math.floor((x - extent) / CELL), x1 = Math.floor((x + extent) / CELL);
    const y0 = Math.floor((y - extent) / CELL), y1 = Math.floor((y + extent) / CELL);
    for (let cx = x0; cx <= x1; cx++)
      for (let cy = y0; cy <= y1; cy++) {
        const l = this.cells.get(this.key(cx, cy));
        if (!l) continue;
        for (const p of l) if (Math.hypot(p.x - x, p.y - y) < p.extent + extent) return true;
      }
    return false;
  }
}

let lastPacked: Sun[] = [];

function packSuns(items: { id: string; extent: number }[]): Sun[] {
  // Reuse the places of the leading suns that haven't changed since the last run.
  let k = 0;
  while (k < items.length && k < lastPacked.length && items[k]!.id === lastPacked[k]!.id && items[k]!.extent === lastPacked[k]!.extent) k++;
  const placed: Sun[] = lastPacked.slice(0, k).map((s) => ({ ...s }));
  const grid = new SunGrid();
  for (const s of placed) grid.add(s);
  for (const it of items.slice(k)) {
    let sun: Sun;
    if (placed.length === 0) {
      sun = { id: it.id, x: 0, y: 0, extent: it.extent };
    } else {
      let i = 0;
      for (;;) {
        const j = spiralPoint(i);
        const x = spiral[j]!, y = spiral[j + 1]!;
        if (!grid.overlaps(x, y, it.extent)) {
          sun = { id: it.id, x, y, extent: it.extent };
          break;
        }
        i++;
      }
    }
    placed.push(sun);
    grid.add(sun);
  }
  lastPacked = placed.map((s) => ({ ...s }));
  return placed;
}
