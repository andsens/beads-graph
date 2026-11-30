import type { Point } from "./layout";

/** The part of the canvas a move is for, in CSS pixels: all of it, unless something covers a side, as the side panel
 *  covers the right (aim-fal.50). */
export interface ViewRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface MoveOptions {
  /** Jump instead of flying. */
  instant?: boolean;
  /** Where on the canvas the target lands, centred; the whole canvas by default. */
  view?: ViewRect;
  /** Called once the flight arrives; not when a pan or zoom of the user aborts it (Anders, on aim-fal.50: "It's an
   *  abort/"cancel flying"") nor when another move replaces it. */
  done?: () => void;
}

/** World to screen: s = (w - c) * k + size / 2, in CSS pixels. */
export class Camera {
  x = 0;
  y = 0;
  k = 1;
  width = 1;
  height = 1;
  private anim?: { path: FlyPath; start: number; dur: number; done?: () => void };

  toScreen(p: Point): Point {
    return { x: (p.x - this.x) * this.k + this.width / 2, y: (p.y - this.y) * this.k + this.height / 2 };
  }

  toWorld(sx: number, sy: number): Point {
    return { x: (sx - this.width / 2) / this.k + this.x, y: (sy - this.height / 2) / this.k + this.y };
  }

  panBy(dx: number, dy: number): void {
    this.interrupt();
    this.x -= dx / this.k;
    this.y -= dy / this.k;
  }

  zoomAt(sx: number, sy: number, factor: number): void {
    this.interrupt();
    const before = this.toWorld(sx, sy);
    this.k = clampZoom(this.k * factor);
    const after = this.toWorld(sx, sy);
    this.x += before.x - after.x;
    this.y += before.y - after.y;
  }

  /** The user takes the camera: a flight stops where it is, and what waited for its arrival is dropped. */
  private interrupt(): void {
    this.anim = undefined;
  }

  /** The whole canvas, as a view rect. */
  get whole(): ViewRect {
    return { x0: 0, y0: 0, x1: this.width, y1: this.height };
  }

  /** The zoom that fits the box [x0,y0]-[x1,y1] into `view` with `pad` pixels round it, at most maxK. */
  fitZoom(x0: number, y0: number, x1: number, y1: number, view = this.whole, pad = 40, maxK = 2): number {
    const vw = view.x1 - view.x0, vh = view.y1 - view.y0;
    return clampZoom(Math.min((vw - 2 * pad) / Math.max(x1 - x0, 1), (vh - 2 * pad) / Math.max(y1 - y0, 1), maxK));
  }

  /** Frame the box [x0,y0]-[x1,y1] in `view` (the whole canvas by default), animated unless instant. */
  frame(x0: number, y0: number, x1: number, y1: number, instant = false, maxK = 2, view?: ViewRect): void {
    const k = this.fitZoom(x0, y0, x1, y1, view, 40, maxK);
    this.moveTo((x0 + x1) / 2, (y0 + y1) / 2, k, { instant, view });
  }

  /** Fly to (x, y) at zoom k (aim-fal.50), unless instant: out partway, across, back in, longer the farther. The point
   *  lands in the centre of `view`. */
  moveTo(x: number, y: number, k: number, opts: MoveOptions | boolean = {}): void {
    const { instant = false, view, done } = typeof opts === "boolean" ? { instant: opts } : opts;
    // The camera centre that puts (x, y) in the middle of the view rect.
    if (view) {
      x -= ((view.x0 + view.x1) / 2 - this.width / 2) / k;
      y -= ((view.y0 + view.y1) / 2 - this.height / 2) / k;
    }
    if (instant) {
      this.anim = undefined;
      this.x = x;
      this.y = y;
      this.k = k;
      done?.();
      return;
    }
    // The path works in view widths (world units across the screen), so the zoom out scales with the screen too.
    const w = Math.min(this.width, this.height);
    const path = flyPath([this.x, this.y, w / this.k], [x, y, w / k]);
    // The clock starts with the first frame that draws the flight, not now: a frame that comes late (the first one
    // after a page load, a view not yet on screen) would otherwise skip most of it (aim-fal.70).
    this.anim = { path, start: NaN, dur: flyDuration(path.S), done };
  }

  /** Advances an animated move; true while one runs. */
  step(now: number): boolean {
    const a = this.anim;
    if (!a) return false;
    if (Number.isNaN(a.start)) a.start = now;
    const t = Math.min(1, (now - a.start) / a.dur);
    const [x, y, w] = a.path.at(easeInOutSine(t));
    this.x = x;
    this.y = y;
    this.k = Math.min(this.width, this.height) / w;
    if (t >= 1) {
      this.anim = undefined;
      a.done?.();
    }
    return true;
  }
}

/** How far a fly-to zooms out on its way: Van Wijk and Nuij's rho; larger zooms out farther, 0 doesn't. */
export const FLY_RHO = 1.2;
/** Milliseconds per unit of path length S (S counts in factors of e of zoom, about), and the bounds. */
export const FLY_MS_PER_S = 450;
export const FLY_MIN_MS = 350;
export const FLY_MAX_MS = 1600;

export function flyDuration(S: number): number {
  return Math.max(FLY_MIN_MS, Math.min(FLY_MAX_MS, 250 + Math.abs(S) * FLY_MS_PER_S));
}

interface FlyPath {
  /** The length of the path, in its own units: factors of e of view width, and pans of a view width. */
  S: number;
  /** The view at u (0 to 1) along the path: centre x, y and view width w. */
  at(u: number): [number, number, number];
}

/** The optimal zoom-and-pan path between two views [x, y, w] (Van Wijk and Nuij, "Smooth and efficient zooming and
 *  panning", 2003): it zooms out as far as makes the move shortest in perceived distance, for FLY_RHO. */
export function flyPath(p0: [number, number, number], p1: [number, number, number], rho = FLY_RHO): FlyPath {
  const [x0, y0, w0] = p0;
  const [x1, y1, w1] = p1;
  const dx = x1 - x0;
  const dy = y1 - y0;
  const d2 = dx * dx + dy * dy;
  const r2 = rho * rho;
  const r4 = r2 * r2;
  if (d2 < 1e-12 * w0 * w0) {
    // No pan worth the name: a zoom, even in log space, with the little pan alongside.
    const S = Math.log(w1 / w0) / rho;
    return { S, at: (u) => [x0 + u * dx, y0 + u * dy, w0 * Math.exp(rho * u * S)] };
  }
  const d1 = Math.sqrt(d2);
  const b0 = (w1 * w1 - w0 * w0 + r4 * d2) / (2 * w0 * r2 * d1);
  const b1 = (w1 * w1 - w0 * w0 - r4 * d2) / (2 * w1 * r2 * d1);
  const q0 = Math.log(Math.sqrt(b0 * b0 + 1) - b0);
  const q1 = Math.log(Math.sqrt(b1 * b1 + 1) - b1);
  const S = (q1 - q0) / rho;
  const c0 = Math.cosh(q0);
  const s0 = Math.sinh(q0);
  return {
    S,
    at(u) {
      if (u >= 1) return [x1, y1, w1];
      const q = rho * u * S + q0;
      const f = (w0 / (r2 * d1)) * (c0 * Math.tanh(q) - s0);
      return [x0 + f * dx, y0 + f * dy, (w0 * c0) / Math.cosh(q)];
    },
  };
}

/** The zoom range. */
export const ZOOM_MIN = 0.03;
export const ZOOM_MAX = 8;

export function clampZoom(k: number): number {
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, k));
}

export function easeInOut(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/** Gentle at both ends, even in the middle: the path itself keeps the perceived speed steady. */
export function easeInOutSine(t: number): number {
  return (1 - Math.cos(Math.PI * t)) / 2;
}
