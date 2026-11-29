// What keeps moving at rest (aim-fal.56): the moving status rings and the bands on the canvas edge towards those out
// of view. Each is a small canvas of its own, just large enough for it, moved into place by a transform.
//
// At rest a sprite is a sheet: one period of its animation drawn once, frame under frame, and played by a stepped
// transform animation that the compositor runs. The page then asks for no animation frames at all. Every frame the
// page draws costs a commit, and in Chromium a commit costs time for each full-screen canvas on the page whether it
// changed or not: drawing these on the overlay every frame cost 500 to 900 ms of main thread per second at zoom 0.8
// (aim-fal.56; an empty requestAnimationFrame loop alone cost about 220). While the camera or the nodes move the
// page draws every frame anyway, and the sprites are drawn live, one frame each, as the overlay drew them.

/** A rectangle in CSS pixels of the view. */
export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** How a sprite moves: one period of `period` ms, played at rest as `frames` frames. `look` names everything else
 *  its drawing depends on (state, colour, size, mix): a sheet with the same look and place is kept as it is. */
export interface Motion {
  period: number;
  frames: number;
  look: string;
}

interface Sprite {
  box: HTMLDivElement;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  /** Position and size in device pixels. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** What the sheet shows, when it is one; undefined while drawn live. */
  sheet?: string;
  anim?: Animation;
  used: boolean;
}

/** The tallest sheet, in device pixels: a large sprite gets fewer frames. */
const MAX_SHEET = 16384;
/** Time in a frame for drawing sheets, in ms. When the camera stops, every sprite needs a new one; those past the
 *  budget are drawn live once more and get theirs in the next frames, so the stop costs no long frame. */
const SHEET_BUDGET = 4;

export class Sprites {
  private sprites = new Map<string, Sprite>();
  private start = 0;
  private built = false;
  private pending = false;

  constructor(private root: HTMLElement) {}

  /** Start a frame: every sprite not drawn again before end() goes. */
  begin(): void {
    this.start = performance.now();
    this.built = this.pending = false;
    for (const s of this.sprites.values()) s.used = false;
  }

  /** Draws the sprite `key` over `r` (CSS pixels). `draw` paints it as it is at time `t` with a context in view
   *  coordinates, as on the full-screen overlay. `live`: draw the frame at `now`; otherwise a sheet that plays on
   *  its own, kept if one with the same look is already in place. */
  draw(key: string, r: Rect, dpr: number, now: number, live: boolean, motion: Motion, draw: (ctx: CanvasRenderingContext2D, t: number) => void): void {
    // Whole CSS pixels for place and size, so that the canvas is neither scaled nor moved off the pixel grid of the
    // scene (a box half a CSS pixel wide gets snapped, and its canvas resampled).
    const cx = Math.floor(r.x0), cy = Math.floor(r.y0);
    const cw = Math.max(1, Math.ceil(r.x1) - cx), ch = Math.max(1, Math.ceil(r.y1) - cy);
    const x = Math.round(cx * dpr), y = Math.round(cy * dpr);
    const w = Math.round(cw * dpr), h = Math.round(ch * dpr);
    let s = this.sprites.get(key);
    if (!s) {
      const box = document.createElement("div");
      const canvas = document.createElement("canvas");
      box.appendChild(canvas);
      this.root.appendChild(box);
      s = { box, canvas, ctx: canvas.getContext("2d")!, x: NaN, y: NaN, w: 0, h: 0, used: true };
      this.sprites.set(key, s);
    }
    s.used = true;
    if (s.w !== w || s.h !== h) {
      s.w = w;
      s.h = h;
      s.box.style.width = `${cw}px`;
      s.box.style.height = `${ch}px`;
      s.sheet = undefined;
    }
    if (s.x !== x || s.y !== y) {
      s.x = x;
      s.y = y;
      s.box.style.transform = `translate(${cx}px, ${cy}px)`;
    }
    // What the drawing depends on beyond the look: where it falls within its device pixel.
    const sheet = `${motion.look}\n${(r.x0 * dpr - x).toFixed(2)} ${(r.y0 * dpr - y).toFixed(2)} ${dpr}`;
    if (!live && s.sheet === sheet) return;
    if (!live && this.built && performance.now() - this.start > SHEET_BUDGET) {
      live = true;
      this.pending = true;
    }
    const frames = live ? 1 : Math.max(1, Math.min(motion.frames, Math.floor(MAX_SHEET / h)));
    if (s.canvas.width !== w || s.canvas.height !== h * frames) {
      s.canvas.width = w;
      s.canvas.height = h * frames;
      s.canvas.style.width = `${cw}px`;
      s.canvas.style.height = `${ch * frames}px`;
    } else {
      s.ctx.setTransform(1, 0, 0, 1, 0, 0);
      s.ctx.clearRect(0, 0, w, h * frames);
    }
    s.anim?.cancel();
    s.anim = undefined;
    if (live) {
      s.sheet = undefined;
      s.ctx.setTransform(dpr, 0, 0, dpr, -x, -y);
      draw(s.ctx, now);
      return;
    }
    s.sheet = sheet;
    this.built = true;
    const step = motion.period / frames;
    for (let i = 0; i < frames; i++) {
      s.ctx.setTransform(dpr, 0, 0, dpr, -x, -y + i * h);
      s.ctx.save();
      s.ctx.beginPath();
      // The same view rectangle in every frame: it lands on rows i * h to (i + 1) * h of the sheet.
      s.ctx.rect(x / dpr, y / dpr, w / dpr, h / dpr);
      s.ctx.clip();
      draw(s.ctx, i * step);
      s.ctx.restore();
    }
    if (frames > 1) {
      // Frame i shows time i * step of the period, in step with the live frames: what was drawn at `now` goes on.
      s.anim = s.canvas.animate([{ transform: "translateY(0)" }, { transform: `translateY(${-ch * frames}px)` }], {
        duration: motion.period,
        iterations: Infinity,
        easing: `steps(${frames}, end)`,
        delay: -(now % motion.period),
      });
    }
  }

  /** End a frame: drop the sprites not drawn in it. Answers whether any is left (`any`), and whether some were drawn
   *  live for want of time and wait for their sheets (`pending`): then the next frame should come. */
  end(): { any: boolean; pending: boolean } {
    for (const [key, s] of this.sprites) {
      if (s.used) continue;
      s.anim?.cancel();
      s.box.remove();
      this.sprites.delete(key);
    }
    return { any: this.sprites.size > 0, pending: this.pending };
  }
}
