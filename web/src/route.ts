// Edge routes (aim-fal.23): the placing agent stores bend points (waypoints) per edge beside the positions; the view
// draws an edge through them as a smooth curve (aim-fal.82.1: a centripetal Catmull-Rom spline, one cubic Bezier per
// leg between two points), and straight where it has none. The curve is sampled into a polyline, so what works on
// lines (the crossing gaps, the arrow heads, the lift) works on it unchanged.
import type { Point } from "./layout";

/** How far apart the samples of a curve lie, in layout units, at most: the crossing index works on these. On screen
 *  each sample step is cut into `sub` steps when zoomed in (`subSteps`), so a segment of the index maps onto `sub`
 *  segments of the screen line. */
export const STEP = 8;
/** Samples per leg, at least and at most. */
const MIN_SAMPLES = 2;
const MAX_SAMPLES = 64;
/** On screen, a sample step at most about this long, in CSS pixels. */
const SCREEN_STEP = 10;

/** How a routed edge curves, per leg of its polyline: samples, and how far the curve may swing out (1 the full
 *  spline, 0 the straight leg), less where the full one would run into a node the leg clears. */
export interface Bends {
  counts: number[];
  scales: number[];
}

/** Screen steps per sample step at zoom `k`. */
export function subSteps(k: number): number {
  return Math.max(1, Math.ceil((k * STEP) / SCREEN_STEP));
}

function samplesFor(p: Point, q: Point): number {
  return Math.max(MIN_SAMPLES, Math.min(MAX_SAMPLES, Math.ceil(Math.hypot(q.x - p.x, q.y - p.y) / STEP)));
}

/** The two inner control points of leg `i` (from `pts[i]` to `pts[i + 1]`) of the centripetal Catmull-Rom spline
 *  through `pts`, pulled towards the leg ends by `scale`. At an end of the line the tangent runs along the leg, so an
 *  edge still leaves a node square to a box side where it attaches there. */
function handles(pts: readonly Point[], i: number, scale: number): [Point, Point] {
  const n = pts.length;
  const p1 = pts[i]!, p2 = pts[i + 1]!;
  const p0 = i > 0 ? pts[i - 1]! : { x: 2 * p1.x - p2.x, y: 2 * p1.y - p2.y };
  const p3 = i + 2 < n ? pts[i + 2]! : { x: 2 * p2.x - p1.x, y: 2 * p2.y - p1.y };
  const d1 = Math.sqrt(Math.hypot(p1.x - p0.x, p1.y - p0.y));
  const d2 = Math.sqrt(Math.hypot(p2.x - p1.x, p2.y - p1.y));
  const d3 = Math.sqrt(Math.hypot(p3.x - p2.x, p3.y - p2.y));
  if (d2 < 1e-6) return [p1, p2];
  // Yuksel et al., "Parameterization and applications of Catmull-Rom curves" (2011), the Bezier form with alpha 1/2.
  const b1 = (c: "x" | "y") => (d1 < 1e-6 ? p1[c] : (d1 * d1 * p2[c] - d2 * d2 * p0[c] + (2 * d1 * d1 + 3 * d1 * d2 + d2 * d2) * p1[c]) / (3 * d1 * (d1 + d2)));
  const b2 = (c: "x" | "y") => (d3 < 1e-6 ? p2[c] : (d3 * d3 * p1[c] - d2 * d2 * p3[c] + (2 * d3 * d3 + 3 * d3 * d2 + d2 * d2) * p2[c]) / (3 * d3 * (d3 + d2)));
  return [
    { x: p1.x + (b1("x") - p1.x) * scale, y: p1.y + (b1("y") - p1.y) * scale },
    { x: p2.x + (b2("x") - p2.x) * scale, y: p2.y + (b2("y") - p2.y) * scale },
  ];
}

/** Leg `i` of the curve through `pts` as `count` steps, its points after the first pushed onto `out`. */
function sampleLeg(out: Point[], pts: readonly Point[], i: number, scale: number, count: number): void {
  const p = pts[i]!, q = pts[i + 1]!;
  const [h1, h2] = handles(pts, i, scale);
  for (let k = 1; k <= count; k++) {
    const t = k / count, s = 1 - t;
    const a = s * s * s, b = 3 * s * s * t, c = 3 * s * t * t, d = t * t * t;
    out.push({ x: a * p.x + b * h1.x + c * h2.x + d * q.x, y: a * p.y + b * h1.y + c * h2.y + d * q.y });
  }
}

/** How the routed edge through `pts` (in layout units) curves. `clears` says whether the samples of a leg keep out of
 *  every node its straight leg keeps out of; where they don't, the leg swings out less (half, a quarter, straight). */
export function bends(pts: readonly Point[], clears?: (curve: Point[], i: number) => boolean): Bends {
  const counts: number[] = [], scales: number[] = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const count = samplesFor(pts[i]!, pts[i + 1]!);
    let scale = 1;
    if (clears && pts.length > 2) {
      for (scale of [1, 0.5, 0.25, 0]) {
        if (scale === 0) break;
        const curve = [pts[i]!];
        sampleLeg(curve, pts, i, scale, count);
        if (clears(curve, i)) break;
      }
    }
    counts.push(count);
    scales.push(scale);
  }
  return { counts, scales };
}

/** The same bends for the line drawn the other way. */
export function reversed(b: Bends): Bends {
  return { counts: [...b.counts].reverse(), scales: [...b.scales].reverse() };
}

/** The curve through `pts` as a polyline: each leg in `b.counts` steps, each cut into `sub` (on screen, `subSteps`).
 *  Without `b`, or with bends for another number of legs, the full spline at the default sample counts. A line of two
 *  points stays as it is. */
export function spline(pts: readonly Point[], b?: Bends, sub = 1): Point[] {
  const n = pts.length;
  if (n < 3) return pts.map((p) => ({ x: p.x, y: p.y }));
  const ok = b && b.counts.length === n - 1;
  const out: Point[] = [{ x: pts[0]!.x, y: pts[0]!.y }];
  for (let i = 0; i + 1 < n; i++) sampleLeg(out, pts, i, ok ? b.scales[i]! : 1, (ok ? b.counts[i]! : samplesFor(pts[i]!, pts[i + 1]!)) * sub);
  return out;
}

/** Where an arrow head `back` units long sits on the end of a line: the point of the line, searched from its end, that
 *  lies exactly `back` from the end (the middle of the head's base), on the segment from point `i` at share `t`, and
 *  the direction from it to the end, so the head follows the curve. Undefined when the whole line is shorter. */
export function headBase(line: readonly Point[], back: number): { i: number; t: number; at: Point; u: [number, number] } | undefined {
  const n = line.length;
  if (n < 2 || !(back > 0)) return undefined;
  const end = line[n - 1]!;
  for (let i = n - 2; i >= 0; i--) {
    const a = line[i]!;
    const dx = end.x - a.x, dy = end.y - a.y;
    const dd = dx * dx + dy * dy;
    if (dd < back * back) continue;
    // On the segment a → b, b nearer than `back`: |end − (a + t (b − a))| = back, the root nearest a.
    const b = line[i + 1]!;
    const sx = b.x - a.x, sy = b.y - a.y;
    const ss = sx * sx + sy * sy;
    const ds = dx * sx + dy * sy;
    const t = ss > 0 ? Math.max(0, Math.min(1, (ds - Math.sqrt(Math.max(0, ds * ds - ss * (dd - back * back)))) / ss)) : 0;
    const at = { x: a.x + sx * t, y: a.y + sy * t };
    const l = Math.hypot(end.x - at.x, end.y - at.y) || 1;
    return { i, t, at, u: [(end.x - at.x) / l, (end.y - at.y) / l] };
  }
  return undefined;
}

/** `pts` ending at the arrow head's base `h` instead of the tip, so the line doesn't run on under the head (where a
 *  see-through line and head would overlap darker, and the line's end would blunt the tip). Same number of points:
 *  those past the base fold onto it, so segment indices (the crossing index, the lift's heights) still match. */
export function cutAtHead<T>(pts: readonly T[], h: { i: number; t: number }, mix: (p: T, q: T, t: number) => T): T[] {
  const out = pts.slice();
  const base = mix(pts[h.i]!, pts[h.i + 1]!, h.t);
  for (let j = h.i + 1; j < out.length; j++) out[j] = base;
  return out;
}

/** Linear mix of two points. */
export function mixPoint(p: Point, q: Point, t: number): Point {
  return { x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t };
}

/** The key of an edge in the stored routes (contract section 2): its two ends as in graph JSON, `from` first. */
export function routeKey(from: string, to: string): string {
  return `${from} ${to}`;
}

/** The points an edge passes through, from `a` to `b`, with `via` between (in order from `a`). */
export function polyline(a: Point, via: readonly Point[] | undefined, b: Point): Point[] {
  return via?.length ? [a, ...via, b] : [a, b];
}

/** Where a routed edge meets the box (half extents `hw`, `hh`) round `c`, coming from its next point `w` (aim-fal.25):
 *  where `w` lies level with the box (beside it, within its height), the left or right side at the height of `w`;
 *  where it lies straight above or below the box (within its width), the top or bottom at the x of `w`; otherwise the
 *  centre, to be cut at the outline (`side` false). No box (a diamond): the centre. Mirrors `attach` in
 *  src/placement.rs. */
export function attach(c: Point, box: { hw: number; hh: number } | undefined, w: Point): { at: Point; side: boolean } {
  if (!box) return { at: c, side: false };
  const dx = w.x - c.x, dy = w.y - c.y;
  if (Math.abs(dy) <= box.hh && Math.abs(dx) > box.hw) return { at: { x: c.x + Math.sign(dx) * box.hw, y: w.y }, side: true };
  if (Math.abs(dx) <= box.hw && Math.abs(dy) > box.hh) return { at: { x: w.x, y: c.y + Math.sign(dy) * box.hh }, side: true };
  return { at: c, side: false };
}

/** The polyline with its first `ta` and last `tb` units cut away (where the edge meets the node outlines). Undefined
 *  when nothing would be left. The direction at either end is that of its own segment, so an edge leaves a node
 *  towards its first bend, not towards the far node. */
export function trim(pts: readonly Point[], ta: number, tb: number): Point[] | undefined {
  if (pts.length < 2) return undefined;
  const out = pts.map((p) => ({ x: p.x, y: p.y }));
  const cut = (i: number, j: number, d: number): boolean => {
    const p = out[i]!, q = out[j]!;
    const len = Math.hypot(q.x - p.x, q.y - p.y);
    if (len <= d) return false;
    p.x += ((q.x - p.x) / len) * d;
    p.y += ((q.y - p.y) / len) * d;
    return true;
  };
  if (pts.length === 2) {
    const len = Math.hypot(out[1]!.x - out[0]!.x, out[1]!.y - out[0]!.y);
    if (len <= ta + tb) return undefined;
  }
  if (!cut(0, 1, ta)) return undefined;
  const n = out.length;
  if (!cut(n - 1, n - 2, tb)) return undefined;
  return out;
}

/** Adds the polyline to the current path. */
export function trace(ctx: CanvasRenderingContext2D | Path2D, pts: readonly Point[]): void {
  const n = pts.length;
  if (n < 2) return;
  ctx.moveTo(pts[0]!.x, pts[0]!.y);
  for (let i = 1; i < n; i++) ctx.lineTo(pts[i]!.x, pts[i]!.y);
}

/** Whether any segment of the polyline may show on a `width` by `height` canvas with `pad` around it. */
export function visible(pts: readonly Point[], width: number, height: number, pad: number): boolean {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pts) {
    x0 = Math.min(x0, p.x);
    y0 = Math.min(y0, p.y);
    x1 = Math.max(x1, p.x);
    y1 = Math.max(y1, p.y);
  }
  return !(x1 < -pad || y1 < -pad || x0 > width + pad || y0 > height + pad);
}
