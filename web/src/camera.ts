import type { Point } from "./layout";

/** World to screen: s = (w - c) * k + size / 2, in CSS pixels. */
export class Camera {
  x = 0;
  y = 0;
  k = 1;
  width = 1;
  height = 1;
  private anim?: { from: [number, number, number]; to: [number, number, number]; start: number; dur: number };

  toScreen(p: Point): Point {
    return { x: (p.x - this.x) * this.k + this.width / 2, y: (p.y - this.y) * this.k + this.height / 2 };
  }

  toWorld(sx: number, sy: number): Point {
    return { x: (sx - this.width / 2) / this.k + this.x, y: (sy - this.height / 2) / this.k + this.y };
  }

  panBy(dx: number, dy: number): void {
    this.anim = undefined;
    this.x -= dx / this.k;
    this.y -= dy / this.k;
  }

  zoomAt(sx: number, sy: number, factor: number): void {
    this.anim = undefined;
    const before = this.toWorld(sx, sy);
    this.k = clampZoom(this.k * factor);
    const after = this.toWorld(sx, sy);
    this.x += before.x - after.x;
    this.y += before.y - after.y;
  }

  /** Frame the box [x0,y0]-[x1,y1], animated unless instant. */
  frame(x0: number, y0: number, x1: number, y1: number, instant = false, maxK = 2): void {
    const pad = 40;
    const k = clampZoom(Math.min((this.width - 2 * pad) / Math.max(x1 - x0, 1), (this.height - 2 * pad) / Math.max(y1 - y0, 1), maxK));
    this.moveTo((x0 + x1) / 2, (y0 + y1) / 2, k, instant);
  }

  moveTo(x: number, y: number, k: number, instant = false): void {
    if (instant) {
      this.anim = undefined;
      this.x = x;
      this.y = y;
      this.k = k;
      return;
    }
    this.anim = { from: [this.x, this.y, this.k], to: [x, y, k], start: performance.now(), dur: 550 };
  }

  /** Advances an animated move; true while one runs. */
  step(now: number): boolean {
    const a = this.anim;
    if (!a) return false;
    const t = Math.min(1, (now - a.start) / a.dur);
    const e = easeInOut(t);
    // Interpolate zoom in log space so it feels even.
    this.k = Math.exp(Math.log(a.from[2]) + (Math.log(a.to[2]) - Math.log(a.from[2])) * e);
    this.x = a.from[0] + (a.to[0] - a.from[0]) * e;
    this.y = a.from[1] + (a.to[1] - a.from[1]) * e;
    if (t >= 1) this.anim = undefined;
    return true;
  }
}

export function clampZoom(k: number): number {
  return Math.max(0.03, Math.min(8, k));
}

export function easeInOut(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}
