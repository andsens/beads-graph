// Edge routes (aim-fal.23): the placing agent stores bend points (waypoints) per edge beside the positions; the view
// draws an edge through them as a polyline with rounded corners, and straight where it has none.
import type { Point } from "./layout";

/** Radius of a rounded corner on screen, in CSS pixels, at most: a corner on short segments gets less. */
export const CORNER = 10;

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

/** Adds the polyline to the current path: straight segments, each inner point a rounded corner of at most `corner`
 *  pixels, less where a neighbouring segment is short. */
export function trace(ctx: CanvasRenderingContext2D | Path2D, pts: readonly Point[], corner = CORNER): void {
  const n = pts.length;
  if (n < 2) return;
  ctx.moveTo(pts[0]!.x, pts[0]!.y);
  for (let i = 1; i < n - 1; i++) {
    const p = pts[i - 1]!, q = pts[i]!, r = pts[i + 1]!;
    const l1 = Math.hypot(q.x - p.x, q.y - p.y);
    const l2 = Math.hypot(r.x - q.x, r.y - q.y);
    const rad = Math.min(corner, l1 / 2, l2 / 2);
    if (rad < 0.5) ctx.lineTo(q.x, q.y);
    else ctx.arcTo(q.x, q.y, r.x, r.y, rad);
  }
  ctx.lineTo(pts[n - 1]!.x, pts[n - 1]!.y);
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

/** The polyline with its corners rounded as `trace` rounds them, as points (each corner a few points along a curve):
 *  for a line that is moved point by point afterwards, as a lifted edge is (aim-fal.85). */
export function rounded(pts: readonly Point[], corner = CORNER): Point[] {
  const n = pts.length;
  if (n < 3) return [...pts];
  const out: Point[] = [pts[0]!];
  for (let i = 1; i < n - 1; i++) {
    const p = pts[i - 1]!, q = pts[i]!, r = pts[i + 1]!;
    const l1 = Math.hypot(q.x - p.x, q.y - p.y);
    const l2 = Math.hypot(r.x - q.x, r.y - q.y);
    const rad = Math.min(corner, l1 / 2, l2 / 2);
    if (rad < 0.5) {
      out.push(q);
      continue;
    }
    // A quadratic curve from `rad` before the corner to `rad` after it, the corner its control point.
    const a = { x: q.x + ((p.x - q.x) * rad) / l1, y: q.y + ((p.y - q.y) * rad) / l1 };
    const b = { x: q.x + ((r.x - q.x) * rad) / l2, y: q.y + ((r.y - q.y) * rad) / l2 };
    for (let k = 0; k <= 4; k++) {
      const t = k / 4, s = 1 - t;
      out.push({ x: s * s * a.x + 2 * s * t * q.x + t * t * b.x, y: s * s * a.y + 2 * s * t * q.y + t * t * b.y });
    }
  }
  out.push(pts[n - 1]!);
  return out;
}
