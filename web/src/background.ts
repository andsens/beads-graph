// The background texture (aim-fal.30): a faint dot grid behind the layout, so it moves with pan and zoom and keeps
// you oriented, on an element under the transparent canvas. It lies a little farther back than the nodes, panning
// slower and zooming less (parallax.ts, aim-e2ux). Two levels, a fine grid and a coarse one at RATIO times its
// spacing: the fine dots fade in as their spacing on screen grows from MIN to 2 * MIN pixels and grow towards the
// coarse size, and where they would get denser than MIN the coarse level becomes the fine one, so the dots never
// get too dense or too sparse and nothing jumps. Panning only moves the element (a transform the compositor applies
// without repainting); the dots are rebuilt when the zoom changes. Nothing runs at rest.
import type { Camera } from "./camera";
import type { Palette } from "./theme";
import { gridPan, gridZoom } from "./parallax";

const BASE = 40;
const RATIO = 4;
const MIN = 12;

export class BackgroundGrid {
  private image = "";
  private transform = "";

  constructor(private el: HTMLElement) {}

  update(cam: Camera, pal: Palette): void {
    if (!(cam.k > 0)) return;
    // Behind the nodes (aim-e2ux): the grid zooms less than the camera and pans slower.
    const k = gridZoom(cam.k);
    const pan = gridPan() * cam.k;
    // The finest level whose spacing on screen is at least MIN pixels.
    const n = Math.ceil(Math.log(MIN / (BASE * k)) / Math.log(RATIO));
    const f = BASE * Math.pow(RATIO, n) * k; // fine spacing on screen
    const cell = f * RATIO;
    const fineAlpha = Math.max(0, Math.min(1, (f - MIN) / MIN));
    const fineR = (1 + Math.max(0, Math.min(1, (f - MIN) / (MIN * (RATIO - 1))))) / 2;
    const dot = (color: string, r: number) =>
      `radial-gradient(circle at center, ${color} 0, ${color} ${r.toFixed(2)}px, transparent ${(r + 0.6).toFixed(2)}px)`;
    const layers = [`${dot(pal.gridDot, 1)} 0 0 / ${cell}px ${cell}px`];
    if (fineAlpha > 0.02) layers.push(`${dot(scaleAlpha(pal.gridDot, fineAlpha), fineR)} 0 0 / ${f}px ${f}px`);
    const image = layers.join(", ");
    if (image !== this.image) {
      this.el.style.background = image;
      this.image = image;
    }
    // The grid origin falls on a coarse dot, which the gradients put at the centre of a cell; it lies on the layout
    // origin when the camera looks there, and moves at the grid pan speed. The element is a cell larger than the window
    // on every side and moves by less than a cell.
    const mod = (v: number) => ((v % cell) + cell) % cell;
    const ox = (0 - cam.x) * pan + cam.width / 2 - cell / 2;
    const oy = (0 - cam.y) * pan + cam.height / 2 - cell / 2;
    const transform = `translate(${(mod(ox) - cell).toFixed(2)}px, ${(mod(oy) - cell).toFixed(2)}px)`;
    if (transform !== this.transform) {
      this.el.style.transform = transform;
      this.el.style.inset = `${-cell}px auto auto ${-cell}px`;
      this.el.style.width = `calc(100% + ${3 * cell}px)`;
      this.el.style.height = `calc(100% + ${3 * cell}px)`;
      this.transform = transform;
    }
  }
}

/** rgba(r,g,b,a) with a scaled by f. */
function scaleAlpha(rgba: string, f: number): string {
  const m = rgba.match(/rgba\(([^,]+),([^,]+),([^,]+),([^)]+)\)/);
  if (!m) return rgba;
  return `rgba(${m[1]},${m[2]},${m[3]},${(Number(m[4]) * f).toFixed(3)})`;
}
