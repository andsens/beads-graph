// Depth that carries meaning, two trials (aim-fal.57, aim-fal.58; the camera parallax of aim-e2ux carried none).
//
// Elevation: every node stands a little off the ground with a small soft shadow under it; one with a running session
// a step higher, one with a waiting session (it needs you) highest. The shadows are blurred once per size into small canvases and stamped
// with drawImage; a canvas shadow blur on every frame would cost the blur each time.
//
// Crossings: where two drawn edges cross, the one below breaks around the one above with a small gap, as in a knot
// diagram; an edge that runs through a box it does not end at breaks around the box, so it passes under it. Which
// segments may cross or run through a box is worked out in layout units once per layout (a grid over the segments
// and the node boxes); each frame only checks those candidates on screen and cuts the gaps.
import type { Point } from "./layout";
import type { Box } from "./boxes";

// --- Elevation ------------------------------------------------------------------------------------------------

/** 0 at rest (every node), 1 running, 2 waiting. */
export type Lift = 0 | 1 | 2;

/** How a node casts its shadow at each lift, in CSS pixels at a box of full size: the drop below the node, the blur, how much
 *  wider than the node, and the opacity by theme. Smaller boxes (zoomed out) get a drop and blur in proportion to their half height. */
const LIFT = {
  0: { drop: 6, blur: 9, spread: 1, light: 0.3, dark: 0.75 },
  1: { drop: 8, blur: 11.5, spread: 1.5, light: 0.35, dark: 0.82 },
  2: { drop: 10, blur: 14, spread: 2, light: 0.4, dark: 0.9 },
} as const;
/** Drop and blur as a share of the half height of the box, at most the values above. */
const LIFT_SHARE = { 0: 0.32, 1: 0.42, 2: 0.52 } as const;
/** Below this half height (a box) or radius (a diamond) on screen, no shadow: too small to read as lifted. Higher for
 *  nodes at rest, which are most of them: zoomed out their shadows would cost a stamp each and hardly show. */
const LIFT_MIN = { 0: 5, 1: 3, 2: 3 } as const;

const shadowCache = new Map<string, { canvas: HTMLCanvasElement; pad: number }>();

/** The shadow of the node outline (a box, or a diamond of half diagonal `d`) under a node lifted by `lift`, drawn
 *  on `ctx` with `alpha`. */
export function drawShadow(ctx: CanvasRenderingContext2D, c: Point, box: Box | undefined, d: number, lift: Lift, dark: boolean, alpha: number, dpr: number): void {
  if (alpha <= 0.01) return;
  const size = box ? box.hh : d * 0.8;
  if (size < LIFT_MIN[lift]) return;
  const spec = LIFT[lift];
  const share = Math.min(1, (size * LIFT_SHARE[lift]) / spec.drop);
  const drop = spec.drop * share;
  const blur = Math.max(1, spec.blur * share);
  // Quantised so a pan reuses the same sprite; a sprite per size and theme.
  const q = (v: number) => Math.round(v * 2) / 2;
  // A little wider than the node, so the shadow shows at its sides past the status ring.
  const grow = spec.spread * share;
  const hw = q((box ? box.hw : d) + grow), hh = q((box ? box.hh : d) + grow);
  const key = `${box ? "b" : "d"}|${hw}|${hh}|${q(blur)}|${lift}|${dark ? 1 : 0}|${dpr}`;
  let s = shadowCache.get(key);
  if (!s) {
    if (shadowCache.size > 300) shadowCache.clear();
    const pad = Math.ceil(q(blur) * 2 + 2);
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil((2 * hw + 2 * pad) * dpr);
    canvas.height = Math.ceil((2 * hh + 2 * pad) * dpr);
    const g = canvas.getContext("2d")!;
    // The shape itself far off the canvas, its shadow thrown onto it: a blurred silhouette without the shape.
    const off = 10000;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.shadowColor = `rgba(0,0,0,${dark ? spec.dark : spec.light})`;
    g.shadowBlur = q(blur) * dpr;
    g.shadowOffsetX = off * dpr;
    g.fillStyle = "#000";
    g.beginPath();
    const cx = pad + hw - off, cy = pad + hh;
    if (box) g.roundRect(cx - hw, cy - hh, 2 * hw, 2 * hh, Math.min(4, hh));
    else {
      g.moveTo(cx, cy - hh);
      g.lineTo(cx + hw, cy);
      g.lineTo(cx, cy + hh);
      g.lineTo(cx - hw, cy);
      g.closePath();
    }
    g.fill();
    s = { canvas, pad };
    shadowCache.set(key, s);
  }
  const prev = ctx.globalAlpha;
  ctx.globalAlpha = prev * alpha;
  ctx.drawImage(s.canvas, c.x - hw - s.pad, c.y - hh - s.pad + drop, s.canvas.width / dpr, s.canvas.height / dpr);
  ctx.globalAlpha = prev;
}

// --- Crossings ------------------------------------------------------------------------------------------------

/** An edge as drawn this frame: its polyline on screen (after the cuts at its ends), how it ranks for over and under,
 *  its line width, and the nodes it joins. */
export interface Stroke {
  key: string;
  line: Point[];
  rank: number;
  width: number;
  a: string;
  b: string;
  /** Pixels at the end of the line that stay whole (the arrow head). */
  keepEnd: number;
  /** Segments of the line per segment of its edge in the index: a curve sampled finer on screen than in layout units
   *  (aim-fal.82.1). 1 when left out. */
  sub?: number;
}

/** An edge in layout units, for the index: its key, the polyline in the order it is drawn, the nodes it joins. */
export interface WorldEdge {
  key: string;
  pts: Point[];
  a: string;
  b: string;
}

/** A node shape for the index (layout units) or on screen (pixels): a box of half extents, or a diamond of half
 *  diagonal `d`. */
export interface Shape {
  c: Point;
  hw: number;
  hh: number;
  diamond: boolean;
  /** Where its text starts and ends on screen (aim-fal.88): the rectangle x0, y0, x1, y1 of the title lines, for the
   *  fade of a lifted edge over the box. */
  text?: [number, number, number, number];
}

/** Gap between an edge and what it passes under, in CSS pixels on either side. */
const GAP = 2.5;
/** Crossings flatter than this (sine of the angle, about 15°) get no gap: the gap would run long along the line. */
const MIN_SIN = 0.26;

interface Cand {
  other: string;
  i: number;
  j: number;
}

export class CrossingIndex {
  /** Per edge: the edges whose segments cross its segments in layout units (each pair stored on both). */
  cross = new Map<string, Cand[]>();
  /** Per edge: the nodes a segment runs through, by segment index. */
  through = new Map<string, { i: number; node: string }[]>();
  /** What it was built from. */
  version = -1;
  model?: object;
  /** Whether related edges were left out, as arches (aim-fal.76). */
  arch = false;
  /** Whether blocks edges were left out, lifted (aim-fal.85). */
  lift = false;
  /** Time the last build took, in ms (for measuring). */
  buildMs = 0;

  build(edges: WorldEdge[], shapes: Map<string, Shape>): void {
    const t0 = performance.now();
    this.cross = new Map();
    this.through = new Map();
    // Segments into the grid cells they pass through; each new one tested against those already in its cells. Two
    // segments that cross share the cell of their crossing, a segment through a box a cell of the box.
    type Seg = { e: number; i: number; p: Point; q: Point };
    const grid = new Map<number, Seg[]>();
    edges.forEach((e, ei) => {
      for (let i = 0; i + 1 < e.pts.length; i++) {
        const p = e.pts[i]!, q = e.pts[i + 1]!;
        const seg: Seg = { e: ei, i, p, q };
        cellsAlong(p, q, (k) => {
          let l = grid.get(k);
          if (!l) grid.set(k, (l = []));
          for (const o of l) {
            if (o.e === ei) continue;
            const x = intersect(o.p, o.q, p, q);
            if (!x) continue;
            // Counted once, in the cell where they cross (two segments share more cells than that one).
            const at = { x: o.p.x + (o.q.x - o.p.x) * x[0], y: o.p.y + (o.q.y - o.p.y) * x[0] };
            if (cellKey(Math.floor(at.x / CELL), Math.floor(at.y / CELL)) !== k) continue;
            const f = edges[o.e]!;
            // Where they meet at a node they share, or inside a node either ends at, is no crossing.
            if (contains(shapes.get(e.a), at, 1) || contains(shapes.get(e.b), at, 1) || contains(shapes.get(f.a), at, 1) || contains(shapes.get(f.b), at, 1)) continue;
            push(this.cross, e.key, { other: f.key, i, j: o.i });
            push(this.cross, f.key, { other: e.key, i: o.i, j: i });
          }
          l.push(seg);
        });
      }
    });
    // Node boxes into a grid of their own; each segment checked against the boxes in the cells it passes through.
    const nodes = new ShapeGrid(shapes);
    for (const e of edges) {
      for (let i = 0; i + 1 < e.pts.length; i++) {
        nodes.hits(e.pts[i]!, e.pts[i + 1]!, 1, (id) => {
          if (id !== e.a && id !== e.b) push(this.through, e.key, { i, node: id });
        });
      }
    }
    this.buildMs = performance.now() - t0;
  }

  /** The strokes cut into pieces: each broken where a stroke above it crosses, and where it runs through a node
   *  (`shapeOf` gives a node shape on screen). Which of two lies above goes by rank, then key (`above`). */
  cut(strokes: Stroke[], shapeOf: (id: string) => Shape | undefined): Map<Stroke, Point[][]> {
    const byKey = new Map<string, Stroke>();
    for (const s of strokes) byKey.set(s.key, s);
    const out = new Map<Stroke, Point[][]>();
    for (const s of strokes) {
      const gaps: [number, number][] = [];
      const n = s.line.length;
      // Arc length to the start of each segment.
      const at: number[] = [0];
      for (let i = 1; i < n; i++) at.push(at[i - 1]! + Math.hypot(s.line[i]!.x - s.line[i - 1]!.x, s.line[i]!.y - s.line[i - 1]!.y));
      const len = at[n - 1]!;
      // A segment of the index is `sub` segments of the line on screen: each pair of those is checked.
      const ss = s.sub ?? 1;
      for (const c of this.cross.get(s.key) ?? []) {
        const o = byKey.get(c.other);
        if (!o || !above(o, s)) continue;
        const os = o.sub ?? 1;
        for (let a = c.i * ss; a < (c.i + 1) * ss && a + 1 < n; a++) {
          for (let b = c.j * os; b < (c.j + 1) * os && b + 1 < o.line.length; b++) {
            const p = s.line[a]!, q = s.line[a + 1]!, u = o.line[b]!, v = o.line[b + 1]!;
            const x = intersect(p, q, u, v);
            if (!x) continue;
            const pt = { x: p.x + (q.x - p.x) * x[0], y: p.y + (q.y - p.y) * x[0] };
            if ([s.a, s.b, o.a, o.b].some((id) => contains(shapeOf(id), pt, 2))) continue;
            const l1 = Math.hypot(q.x - p.x, q.y - p.y), l2 = Math.hypot(v.x - u.x, v.y - u.y);
            const sin = Math.abs(((q.x - p.x) * (v.y - u.y) - (q.y - p.y) * (v.x - u.x)) / (l1 * l2 || 1));
            if (sin < MIN_SIN) continue;
            const half = (o.width / 2 + GAP) / sin;
            const m = at[a]! + l1 * x[0];
            gaps.push([m - half, m + half]);
          }
        }
      }
      for (const t of this.through.get(s.key) ?? []) {
        const sh = shapeOf(t.node);
        if (!sh) continue;
        for (let a = t.i * ss; a < (t.i + 1) * ss && a + 1 < n; a++) {
          const r = clip(s.line[a]!, s.line[a + 1]!, sh, GAP + s.width / 2);
          if (!r) continue;
          const l1 = at[a + 1]! - at[a]!;
          gaps.push([at[a]! + l1 * r[0], at[a]! + l1 * r[1]]);
        }
      }
      if (!gaps.length) {
        out.set(s, [s.line]);
        continue;
      }
      // Merged, and kept off the end that carries the arrow.
      gaps.sort((g, h) => g[0] - h[0]);
      const merged: [number, number][] = [];
      for (const g of gaps) {
        g[1] = Math.min(g[1], len - s.keepEnd);
        if (g[1] <= g[0]) continue;
        const last = merged[merged.length - 1];
        if (last && g[0] <= last[1]) last[1] = Math.max(last[1], g[1]);
        else merged.push([g[0], g[1]]);
      }
      out.set(s, pieces(s.line, at, merged));
    }
    return out;
  }
}

/** Node shapes in grid cells by the cells they cover, to find those a segment runs through. */
export class ShapeGrid {
  private cells = new Map<number, [string, Shape][]>();

  constructor(shapes: Map<string, Shape>) {
    for (const [id, sh] of shapes) {
      for (let cx = Math.floor((sh.c.x - sh.hw) / CELL); cx <= Math.floor((sh.c.x + sh.hw) / CELL); cx++)
        for (let cy = Math.floor((sh.c.y - sh.hh) / CELL); cy <= Math.floor((sh.c.y + sh.hh) / CELL); cy++) {
          const k = cellKey(cx, cy);
          const l = this.cells.get(k);
          if (l) l.push([id, sh]);
          else this.cells.set(k, [[id, sh]]);
        }
    }
  }

  /** Calls `f` once with each node whose shape, grown by `grow`, segment pq runs through. */
  hits(p: Point, q: Point, grow: number, f: (id: string) => void): void {
    const seen = new Set<string>();
    cellsAlong(p, q, (k) => {
      for (const [id, sh] of this.cells.get(k) ?? []) {
        if (seen.has(id)) continue;
        seen.add(id);
        if (clip(p, q, sh, grow)) f(id);
      }
    });
  }

  /** Calls `f` with the stretch [t0, t1] of segment pq inside each shape it runs through, but the shapes of `a` and
   *  `b`, and the shape. Stretches may overlap. */
  spans(p: Point, q: Point, a: string, b: string, f: (t0: number, t1: number, sh: Shape) => void): void {
    // Most segments of a sampled line lie in one cell: no walk, nothing to see twice.
    const cx = Math.floor(p.x / CELL), cy = Math.floor(p.y / CELL);
    if (cx === Math.floor(q.x / CELL) && cy === Math.floor(q.y / CELL)) {
      for (const [id, sh] of this.cells.get(cellKey(cx, cy)) ?? []) {
        if (id === a || id === b) continue;
        const r = clip(p, q, sh, 0);
        if (r) f(r[0], r[1], sh);
      }
      return;
    }
    const seen = new Set<string>();
    cellsAlong(p, q, (k) => {
      for (const [id, sh] of this.cells.get(k) ?? []) {
        if (id === a || id === b || seen.has(id)) continue;
        seen.add(id);
        const r = clip(p, q, sh, 0);
        if (r) f(r[0], r[1], sh);
      }
    });
  }
}

/** Steps of the fade of a lifted edge over a box (aim-fal.88): a segment's fade runs from 0, as faint as it gets, to
 *  FADE_STEPS, full strength (not over a box). Fine enough that the steps don't show along the ramp. */
export const FADE_STEPS = 10;
/** Longest piece of a line over a box, in pixels, that takes one fade step. */
const FADE_PIECE = 1.5;

/** How far point `p` inside shape `sh` is from fading out (aim-fal.88): 1 at its border, down to 0 where its text
 *  starts, in x or y, whichever is nearer the border; 0 throughout without text. */
export function fadeAt(p: Point, sh: Shape): number {
  const t = sh.text;
  if (!t) return 0;
  const along = (v: number, lo: number, hi: number, a: number, b: number) =>
    v < a ? (a - lo > 1e-6 ? (a - v) / (a - lo) : 1) : v > b ? (hi - b > 1e-6 ? (v - b) / (hi - b) : 1) : 0;
  const f = Math.max(along(p.x, sh.c.x - sh.hw, sh.c.x + sh.hw, t[0], t[2]), along(p.y, sh.c.y - sh.hh, sh.c.y + sh.hh, t[1], t[3]));
  return Math.min(1, f);
}

/** A lifted line (points `pts` at height shares `u`) where it passes over a shape of `grid` on screen other than those
 *  of its ends `a` and `b` (aim-fal.88): the points with points added at each border crossed and every FADE_PIECE
 *  pixels over a shape, and for each segment its fade step (FADE_STEPS where it lies over none; over several, the
 *  faintest). None when it passes over none. */
export function overSplit(pts: Point[], u: number[], grid: ShapeGrid, a: string, b: string): { pts: Point[]; u: number[]; fade: number[] } | undefined {
  let out: { pts: Point[]; u: number[]; fade: number[] } | undefined;
  const spans: [number, number, Shape][] = [];
  const cuts: number[] = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const p = pts[i]!, q = pts[i + 1]!;
    spans.length = 0;
    grid.spans(p, q, a, b, (t0, t1, sh) => spans.push([t0, t1, sh]));
    if (!spans.length) {
      if (out) {
        out.pts.push(q);
        out.u.push(u[i + 1]!);
        out.fade.push(FADE_STEPS);
      }
      continue;
    }
    if (!out) out = { pts: pts.slice(0, i + 1), u: u.slice(0, i + 1), fade: new Array<number>(i).fill(FADE_STEPS) };
    const o = out;
    const add = (t: number, fade: number) => {
      if (t <= 0) return;
      o.pts.push(t >= 1 ? q : { x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t });
      o.u.push(t >= 1 ? u[i + 1]! : u[i]! + (u[i + 1]! - u[i]!) * t);
      o.fade.push(fade);
    };
    // Between the borders crossed the shapes over the segment stay the same; each such stretch over one goes in
    // pieces, each of the faintest step at its middle.
    cuts.length = 0;
    cuts.push(0, 1);
    for (const [t0, t1] of spans) cuts.push(Math.max(0, t0), Math.min(1, t1));
    cuts.sort((g, h) => g - h);
    const len = Math.hypot(q.x - p.x, q.y - p.y);
    for (let c = 0; c + 1 < cuts.length; c++) {
      const s0 = cuts[c]!, s1 = cuts[c + 1]!;
      if (s1 - s0 <= 1e-9) continue;
      const m = (s0 + s1) / 2;
      const under = spans.filter(([t0, t1]) => t0 <= m && m <= t1);
      if (!under.length) {
        add(s1, FADE_STEPS);
        continue;
      }
      const n = Math.max(1, Math.ceil(((s1 - s0) * len) / FADE_PIECE));
      for (let j = 1; j <= n; j++) {
        const tm = s0 + ((j - 0.5) / n) * (s1 - s0);
        const pm = { x: p.x + (q.x - p.x) * tm, y: p.y + (q.y - p.y) * tm };
        let f = 1;
        for (const [, , sh] of under) f = Math.min(f, fadeAt(pm, sh));
        // Never full strength over a box, so a piece there keeps its butt ends.
        add(j === n ? s1 : s0 + (j / n) * (s1 - s0), Math.min(FADE_STEPS - 1, Math.round(f * FADE_STEPS)));
      }
    }
  }
  return out;
}

/** Whether stroke `o` lies above stroke `s`: the higher rank, and between equals the smaller key. */
function above(o: Stroke, s: Stroke): boolean {
  return o.rank > s.rank || (o.rank === s.rank && o.key < s.key);
}

/** Grid cells for the index, in layout units (a task box is 60 wide). */
const CELL = 100;

function cellKey(cx: number, cy: number): number {
  return (cx + 32768) * 65536 + (cy + 32768);
}

/** Calls `f` with the key of every grid cell segment pq passes through, in order (Amanatides and Woo). */
function cellsAlong(p: Point, q: Point, f: (k: number) => void): void {
  let cx = Math.floor(p.x / CELL), cy = Math.floor(p.y / CELL);
  const ex = Math.floor(q.x / CELL), ey = Math.floor(q.y / CELL);
  const dx = q.x - p.x, dy = q.y - p.y;
  const sx = Math.sign(dx), sy = Math.sign(dy);
  const tdx = sx ? CELL / Math.abs(dx) : Infinity, tdy = sy ? CELL / Math.abs(dy) : Infinity;
  let tx = sx ? ((sx > 0 ? (cx + 1) * CELL : cx * CELL) - p.x) / dx : Infinity;
  let ty = sy ? ((sy > 0 ? (cy + 1) * CELL : cy * CELL) - p.y) / dy : Infinity;
  f(cellKey(cx, cy));
  for (let guard = 0; (cx !== ex || cy !== ey) && guard < 100000; guard++) {
    if (tx < ty) {
      tx += tdx;
      cx += sx;
    } else {
      ty += tdy;
      cy += sy;
    }
    f(cellKey(cx, cy));
  }
}

function push<T>(m: Map<string, T[]>, k: string, v: T): void {
  const l = m.get(k);
  if (l) l.push(v);
  else m.set(k, [v]);
}

/** Where segments pq and uv cross, as fractions along each; undefined when they don't (or are parallel). */
function intersect(p: Point, q: Point, u: Point, v: Point): [number, number] | undefined {
  const rx = q.x - p.x, ry = q.y - p.y, sx = v.x - u.x, sy = v.y - u.y;
  const den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-9) return undefined;
  const wx = u.x - p.x, wy = u.y - p.y;
  const t = (wx * sy - wy * sx) / den;
  const s = (wx * ry - wy * rx) / den;
  return t > 0 && t < 1 && s > 0 && s < 1 ? [t, s] : undefined;
}

/** Whether point `p` lies inside the shape grown by `grow`. */
function contains(sh: Shape | undefined, p: Point, grow: number): boolean {
  if (!sh) return false;
  const dx = Math.abs(p.x - sh.c.x), dy = Math.abs(p.y - sh.c.y);
  if (sh.diamond) return dx + dy <= sh.hw + grow * Math.SQRT2;
  return dx <= sh.hw + grow && dy <= sh.hh + grow;
}

/** The part of segment pq inside the shape grown by `grow`, as fractions [t0, t1] along it (Liang-Barsky; a diamond
 *  in coordinates turned by 45°). Undefined when it misses. */
function clip(p: Point, q: Point, sh: Shape, grow: number): [number, number] | undefined {
  let ax = p.x - sh.c.x, ay = p.y - sh.c.y, dx = q.x - p.x, dy = q.y - p.y;
  let hx: number, hy: number;
  if (sh.diamond) {
    [ax, ay, dx, dy] = [ax + ay, ax - ay, dx + dy, dx - dy];
    hx = hy = sh.hw + grow * Math.SQRT2;
  } else {
    hx = sh.hw + grow;
    hy = sh.hh + grow;
  }
  let t0 = 0, t1 = 1;
  for (const [d, a, h] of [[dx, ax, hx], [dy, ay, hy]] as const) {
    if (Math.abs(d) < 1e-12) {
      if (Math.abs(a) > h) return undefined;
      continue;
    }
    let lo = (-h - a) / d, hi = (h - a) / d;
    if (lo > hi) [lo, hi] = [hi, lo];
    t0 = Math.max(t0, lo);
    t1 = Math.min(t1, hi);
    if (t0 >= t1) return undefined;
  }
  return [t0, t1];
}

/** The polyline with the arc-length intervals `gaps` (sorted, disjoint) cut out. */
function pieces(line: Point[], at: number[], gaps: [number, number][]): Point[][] {
  const pointAt = (m: number): Point => {
    let i = 1;
    while (i < at.length - 1 && at[i]! < m) i++;
    const l = at[i]! - at[i - 1]! || 1;
    const t = Math.max(0, Math.min(1, (m - at[i - 1]!) / l));
    const p = line[i - 1]!, q = line[i]!;
    return { x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t };
  };
  const out: Point[][] = [];
  const len = at[at.length - 1]!;
  let from = 0;
  for (const [g0, g1] of [...gaps, [len + 1, len + 1] as [number, number]]) {
    const to = Math.min(g0, len);
    if (to - from > 0.5) {
      const piece = [pointAt(from)];
      for (let i = 1; i < line.length - 1; i++) if (at[i]! > from && at[i]! < to) piece.push(line[i]!);
      piece.push(pointAt(to));
      out.push(piece);
    }
    from = Math.max(from, g1);
  }
  return out;
}

// --- Arches -------------------------------------------------------------------------------------------------------
//
// Related edges dip under the plane in an arch (aim-fal.76): each runs from the rim of one node down to a depth that
// grows with its length and back up to the other. Seen from the viewer, who looks straight down on the plane from
// above the middle of the window, a point below the plane shows nearer that middle, the vanishing point (perspective:
// the deep part moves less when panning). Nothing else moves it, so an arch reads as one perspective anywhere in the
// window: it bows away from the edges and corners and lies flat where it runs through the middle. Deeper, the dashes
// get shorter and thinner and fade into the background. The deep middle is drawn under the bases, the whole arch under
// the nodes; as it lies under every surface edge, it takes no part in the crossings.

/** The arches as Anders tuned them (aim-fal.76). */
export const ARCH: {
  share: number; max: number; drop: number; eye: number; shrink: number; fade: number; under: number; dash: number;
} = {
  /** Depth at the middle as a share of the chord, in layout units, easing towards the limit `max`: short arches sink by
   *  share × chord, long ones keep sinking deeper, ever more slowly, and never past `max` (Anders: "The long arches
   *  should hang deeper"; a hard cap of 90 sank every edge past ~320 units the same). */
  share: 0.12, // Anders' settings from the dev controls, 2026-11-30
  max: 1500,
  /** How far down on screen a point at depth z shows, per unit of depth: an oblique view from the south. 0 since
   *  Anders found the shape inconsistent across the window ("doesn't make sense perspective wise"): mixed with the
   *  perspective an arch sagged far at one pan position and lay flat at another. Kept as a dev slider to compare. */
  drop: 0,
  /** Height of the eye above the plane, in CSS pixels: a point at depth z px is drawn nearer the window middle by the
   *  factor eye / (eye + z). 0 turns the perspective off. */
  eye: 1220, // Anders' settings from the dev controls, 2026-11-30 (450 after "But no parallax on them?", then tuned)
  /** At the deepest point: line width and dash length shrink by this share, and the opacity by `fade`. */
  shrink: 0.4,
  fade: 0.55,
  /** Deeper than this share of its own deepest point, a dash goes under the bases. */
  under: 0.3,
  /** Dash and gap at the surface, in CSS pixels (as the related edges on the surface: 4 and 4). */
  dash: 4,
};

/** Depth levels a dash is batched into. */
export const ARCH_LEVELS = 6;

export interface ArchFrame {
  /** Middle of the window, the vanishing point. */
  cx: number;
  cy: number;
  /** Camera zoom: screen pixels per layout unit. */
  k: number;
  eye: number;
}

/** The point at `t` (0 to 1) of the arch from p to q (on screen, `zmax` its depth at the middle in screen pixels),
 *  and its depth there as a share of zmax. */
export function archAt(p: Point, q: Point, zmax: number, t: number, f: ArchFrame): { x: number; y: number; u: number } {
  const u = 4 * t * (1 - t);
  const z = zmax * u;
  const s = f.eye > 0 ? f.eye / (f.eye + z) : 1;
  const x = p.x + (q.x - p.x) * t, y = p.y + (q.y - p.y) * t;
  return { x: f.cx + (x - f.cx) * s, y: f.cy + (y - f.cy) * s + z * ARCH.drop, u };
}

/** The depth at the middle of the arch from p to q, in screen pixels. */
export function archDepth(p: Point, q: Point, f: ArchFrame): number {
  return softDepth(ARCH.share * Math.hypot(q.x - p.x, q.y - p.y), ARCH.max * f.k);
}

/** `d` eased towards the limit `m`: about `d` while it is small against `m`, never past `m`. */
export function softDepth(d: number, m: number): number {
  return m > 0 ? m * (1 - Math.exp(-d / m)) : 0;
}

/** Cuts the arch from p to q into dashes, each passed to `out` with its depth level (0 at the surface to
 *  ARCH_LEVELS - 1 at the deepest) and whether it lies under the bases. A dash is a short polyline on screen. */
export function archDashes(p: Point, q: Point, f: ArchFrame, out: (pts: Point[], level: number, under: boolean) => void): void {
  const zmax = archDepth(p, q, f);
  const chord = Math.hypot(q.x - p.x, q.y - p.y);
  if (chord < 1) return;
  // Sampled finely enough that a dash is a few points along the curve; arc length at each sample.
  const n = Math.max(8, Math.min(240, Math.ceil(chord / 3)));
  const pts: { x: number; y: number; u: number }[] = [];
  const at: number[] = [];
  for (let i = 0; i <= n; i++) {
    const c = archAt(p, q, zmax, i / n, f);
    at.push(i ? at[i - 1]! + Math.hypot(c.x - pts[i - 1]!.x, c.y - pts[i - 1]!.y) : 0);
    pts.push(c);
  }
  const len = at[n]!;
  let i = 0;
  const pointAt = (m: number): { x: number; y: number; u: number } => {
    while (i < n - 1 && at[i + 1]! < m) i++;
    const a = pts[i]!, b = pts[i + 1]!;
    const l = at[i + 1]! - at[i]! || 1;
    const t = Math.max(0, Math.min(1, (m - at[i]!) / l));
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, u: a.u + (b.u - a.u) * t };
  };
  for (let m = 0; m < len; ) {
    const start = pointAt(m);
    const scale = 1 - ARCH.shrink * start.u;
    const dash = ARCH.dash * scale;
    const end = Math.min(len, m + dash);
    const line: Point[] = [{ x: start.x, y: start.y }];
    for (let j = i + 1; j <= n && at[j]! < end; j++) line.push({ x: pts[j]!.x, y: pts[j]!.y });
    const e = pointAt(end);
    line.push({ x: e.x, y: e.y });
    const u = (start.u + e.u) / 2;
    out(line, Math.min(ARCH_LEVELS - 1, Math.floor(u * ARCH_LEVELS)), u > ARCH.under);
    m += 2 * dash;
  }
}

/** Depth share at the middle of a level, for its width and opacity. */
export function archLevelDepth(level: number): number {
  return (level + 0.5) / ARCH_LEVELS;
}

// --- Lifted edges -------------------------------------------------------------------------------------------------
//
// Blocks edges arch up over the plane (aim-fal.85), the mirror of the related arches: each rises from the rim of one
// node to a height at its middle that grows with its length, and comes down on the other. The same viewer as for the
// arches (ARCH.eye above the window middle) sees a point above the plane further from that middle, by the factor
// eye / (eye − height): the lifted middle bows away from the window middle, moves a little more than the ends when
// panning, and draws a little wider and stronger. A routed edge lifts along its route. A soft shadow of the line lies on
// the plane, dropped below it by a share of the height, so the height reads where the line passes over nodes. The
// lifted edges draw over the nodes and bases; as they lie above every surface edge, they take no part in the crossings.

/** Live: the dev controls below change share, max and shadow while Anders tunes them. */
export const RISE: { share: number; max: number; grow: number; bright: number; shadow: number; drop: number } = {
  /** Height at the middle as a share of the length, in layout units, easing towards the limit `max` (as ARCH). */
  share: 0.1, // Anders' final values from the dev controls, 2026-12-01
  max: 300,
  /** At the highest point: line width grows by this share, opacity by `bright` (up to full). */
  grow: 0.5,
  bright: 0.25,
  /** Opacity of the shadow on the plane at the surface; 0 turns it off. */
  shadow: 0.4,
  /** How far below the line its shadow falls, as a share of the height (light from above, a little north). */
  drop: 0.25,
};


/** Height levels a piece of a lifted line is batched into. */
export const RISE_LEVELS = 6;

/** Never higher than this share of the eye: the factor eye / (eye − height) stays at most 1 / (1 − share). */
const RISE_CAP = 0.6;

/** The height at the middle of a lifted line of length `len` (screen pixels), in screen pixels. */
export function riseHeight(len: number, f: ArchFrame): number {
  const h = softDepth(RISE.share * len, RISE.max * f.k);
  return f.eye > 0 ? Math.min(h, f.eye * RISE_CAP) : h;
}

/** Screen point (x, y) on the plane lifted by `z` pixels: further from the window middle. */
function riseProject(x: number, y: number, z: number, f: ArchFrame): Point {
  const s = f.eye > 0 ? f.eye / (f.eye - z) : 1;
  return { x: f.cx + (x - f.cx) * s, y: f.cy + (y - f.cy) * s };
}

/** A polyline on screen lifted into an arch along its arc length: the points of the arch, their height as a share of
 *  the top (0 at the ends, 1 at the middle), and the shadow on the plane. Sampled at most 4 px apart, corners kept. */
export function riseLine(line: Point[], f: ArchFrame): { pts: Point[]; u: number[]; shadow: Point[] } | undefined {
  const at: number[] = [0];
  for (let i = 1; i < line.length; i++) at.push(at[i - 1]! + Math.hypot(line[i]!.x - line[i - 1]!.x, line[i]!.y - line[i - 1]!.y));
  const len = at[at.length - 1]!;
  if (len < 1) return undefined;
  const top = riseHeight(len, f);
  const pts: Point[] = [], u: number[] = [], shadow: Point[] = [];
  const add = (x: number, y: number, m: number) => {
    const t = m / len;
    const w = 4 * t * (1 - t);
    const z = top * w;
    pts.push(riseProject(x, y, z, f));
    u.push(w);
    shadow.push({ x, y: y + z * RISE.drop });
  };
  // Fewer samples per leg for a long line (at most about 160 in all), at least 4 per leg.
  const stepLen = Math.max(4, len / 160);
  for (let i = 0; i + 1 < line.length; i++) {
    const p = line[i]!, q = line[i + 1]!;
    const l = at[i + 1]! - at[i]!;
    const n = Math.max(1, Math.min(200, Math.ceil(l / stepLen)));
    for (let j = 0; j < n; j++) add(p.x + ((q.x - p.x) * j) / n, p.y + ((q.y - p.y) * j) / n, at[i]! + (l * j) / n);
  }
  const last = line[line.length - 1]!;
  add(last.x, last.y, len);
  return { pts, u, shadow };
}

/** The point at arc length `m` along the polyline `line` lifted as riseLine lifts it (for the knobs at its ends). */
export function risePointAt(line: Point[], m: number, f: ArchFrame): Point {
  let len = 0;
  for (let i = 1; i < line.length; i++) len += Math.hypot(line[i]!.x - line[i - 1]!.x, line[i]!.y - line[i - 1]!.y);
  let walked = 0;
  for (let i = 1; i < line.length; i++) {
    const p = line[i - 1]!, q = line[i]!;
    const l = Math.hypot(q.x - p.x, q.y - p.y);
    if (walked + l >= m || i === line.length - 1) {
      const s = l > 0 ? Math.max(0, Math.min(1, (m - walked) / l)) : 0;
      const t = len > 0 ? Math.min(1, m / len) : 0;
      return riseProject(p.x + (q.x - p.x) * s, p.y + (q.y - p.y) * s, riseHeight(len, f) * 4 * t * (1 - t), f);
    }
    walked += l;
  }
  return line[0]!;
}

/** Cuts a lifted line into runs by height level (0 at the surface to RISE_LEVELS − 1 at the top), and where its fade
 *  step `fade` (one per segment, FADE_STEPS without) changes, each passed to `out`; neighbouring runs share their end
 *  point, so the line stays whole. */
export function riseRuns(pts: Point[], u: number[], out: (run: Point[], level: number, fade: number) => void, fade?: number[]): void {
  const lv = (w: number) => Math.min(RISE_LEVELS - 1, Math.floor(w * RISE_LEVELS));
  let run: Point[] = [pts[0]!];
  let level = lv((u[0]! + (u[1] ?? u[0]!)) / 2);
  let on = fade?.[0] ?? FADE_STEPS;
  for (let i = 1; i < pts.length; i++) {
    const l = lv((u[i - 1]! + u[i]!) / 2);
    const o = fade?.[i - 1] ?? FADE_STEPS;
    if (l !== level || o !== on) {
      if (run.length > 1) out(run, level, on);
      run = [pts[i - 1]!];
      level = l;
      on = o;
    }
    run.push(pts[i]!);
  }
  if (run.length > 1) out(run, level, on);
}

/** Height share at the middle of a level, for its width, opacity and shadow. */
export function riseLevelHeight(level: number): number {
  return (level + 0.5) / RISE_LEVELS;
}
