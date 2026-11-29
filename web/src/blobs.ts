// Zoomed out, the status rings give way to colour blobs (aim-fal.36, variant A of Anders' choice): every node with a
// status colour spreads a soft spot in that colour, the spots merge and are cut at a threshold, and the result lies
// under the nodes as a translucent halo. Where colours meet, the one with the most weight takes the area; every node
// keeps a core of its own colour (the minimum representation), so a lone orange or red node in a purple cluster still
// shows at full zoom-out.
//
// The blobs are computed on a small canvas of their own (#blobs, under the scene canvas) that covers the view and some
// margin, and only when the graph, the colours or the zoom changed. A CSS transform puts it in place, so panning and
// redraws of the scene only move a layer the compositor already has: drawn into the scene canvas instead, the upscaled
// image cost about 3 ms of raster per frame at 1380 nodes (headless Chromium, DPR 2), more than the rings it replaces.
import type { Camera } from "./camera";
import type { ModelNode } from "./model";
import type { Scene } from "./scene";
import type { Palette } from "./theme";

/** Blob colours, from the weakest claim on an area to the strongest. */
const STATES = ["finished", "grey", "running", "waiting", "failed"] as const;
export type BlobState = (typeof STATES)[number];
/** Dominance: a pixel takes the colour with the largest density times this weight. */
const WEIGHT = [1, 2, 4, 6, 8];
/** The fill opacity, and how much stronger the states that need you (or work) are drawn. */
const OPACITY = { light: 0.3, dark: 0.34 };
const BOOST = [1, 1, 2.2, 2.2, 2.4];
/** Spot width: 26 layout units, never under 7 px on screen. */
const SIGMA_WORLD = 26;
const SIGMA_MIN_PX = 7;
/** Density (a lone node peaks at 1) where the blob edge lies. */
const THRESHOLD = 0.35;
/** Width of the soft edge, in cells: the canvas is scaled up smoothly, so an edge of about a cell reads as smooth
 *  without blurring. */
const EDGE_CELLS = 1.5;
/** Minimum representation: a disk of the node colour around every node, in CSS px. Larger for the states that need
 *  you, so a lone one reads at a glance at fit; node dots cover the middle of the disk. */
const CORE_PX = [8, 8, 12, 16, 16];

/** Rings fade out and blobs in over this zoom band (smoothstep). */
const K_BLOBS = 0.38;
const K_RINGS = 1.19;

/** How much of the blobs shows at zoom `k`: 1 zoomed out, 0 from K_RINGS in. The rings show 1 minus this. */
export function blobMix(k: number): number {
  const t = Math.min(1, Math.max(0, (k - K_BLOBS) / (K_RINGS - K_BLOBS)));
  return 1 - t * t * (3 - 2 * t);
}

/** A node's blob colour: its ring colour (waiting, failed, running, finished); in-progress nodes without a ring and
 *  blocked ones grey (Anders, on aim-fal.36); none for the rest. */
export function blobState(m: ModelNode, ring: string | undefined): number {
  if (ring) return STATES.indexOf(ring as BlobState);
  if (m.visual === "active" || m.visual === "waiting") return 1;
  return -1;
}

/** Cells of the blob canvas, at most: the cell grows past 2 CSS px when the area would need more. */
const MAX_CELLS = 600_000;
/** While the camera moves, recompute at most this often (when the cache no longer covers the view). */
const MOVING_MS = 250;

interface Cache {
  /** The colours and the theme it shows, and the positions (scene version) it was computed from. */
  key: string;
  version: number;
  k: number;
  /** Layout coordinates the canvas covers. */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  canvas: HTMLCanvasElement;
  at: number;
}

export class Blobs {
  private cache?: Cache;
  private shown = "";

  constructor(private readonly el: HTMLCanvasElement) {}

  hide(): void {
    if (this.shown === "none") return;
    this.el.style.display = "none";
    this.shown = "none";
  }

  /** Puts the blobs under the scene, at opacity `mix`. `states` holds each node blob colour (-1: none). */
  show(
    scene: Scene,
    cam: Camera,
    pal: Palette,
    dark: boolean,
    states: Map<string, number>,
    mix: number,
    moving: boolean,
  ): void {
    const key = colourKey(states, pal);
    const view = {
      x0: cam.toWorld(0, 0).x,
      y0: cam.toWorld(0, 0).y,
      x1: cam.toWorld(cam.width, cam.height).x,
      y1: cam.toWorld(cam.width, cam.height).y,
    };
    let c = this.cache;
    const fits =
      c && c.key === key && c.version === scene.version && cam.k <= c.k * 1.3 && cam.k >= c.k / 1.3 && covers(c, view, scene, states);
    if (!fits) {
      // While the camera or the nodes move (a reflow), a layer with the right colours is kept as it is and computed
      // again once they stop (the scene redraws then), unless it no longer covers the view.
      const usable = c && c.key === key;
      const stale = usable && covers(c!, view, scene, states);
      const now = performance.now();
      if (!usable || !((moving || scene.busy) && (stale || now - c!.at < MOVING_MS))) {
        c = this.cache = compute(scene, cam, pal, dark, states, key, view, this.el);
      }
    }
    if (!c) return this.hide();
    const a = cam.toScreen({ x: c.x0, y: c.y0 });
    const scale = ((c.x1 - c.x0) * cam.k) / c.canvas.width;
    const css = `${c.canvas.width}|${c.canvas.height}|translate(${a.x.toFixed(2)}px,${a.y.toFixed(2)}px) scale(${scale.toFixed(5)})|${mix.toFixed(3)}`;
    if (css === this.shown) return;
    const st = this.el.style;
    if (this.shown === "none" || !this.shown) st.display = "block";
    st.width = `${c.canvas.width}px`;
    st.height = `${c.canvas.height}px`;
    st.transform = `translate(${a.x.toFixed(2)}px,${a.y.toFixed(2)}px) scale(${scale.toFixed(5)})`;
    st.opacity = mix.toFixed(3);
    this.shown = css;
  }
}

/** The colours of the nodes and the theme. */
function colourKey(states: Map<string, number>, pal: Palette): string {
  let h = 0;
  for (const [id, s] of states) {
    for (let i = 0; i < id.length; i++) h = (Math.imul(h, 31) + id.charCodeAt(i)) | 0;
    h = (Math.imul(h, 31) + s + 2) | 0;
  }
  return `${pal.bg}|${states.size}|${h}`;
}

/** The cache covers the view, or at least every part of it that has blobs (the graph ends inside the cache). */
function covers(c: Cache, v: { x0: number; y0: number; x1: number; y1: number }, scene: Scene, states: Map<string, number>): boolean {
  if (v.x0 >= c.x0 && v.y0 >= c.y0 && v.x1 <= c.x1 && v.y1 <= c.y1) return true;
  const g = graphBox(scene, states, c.k);
  if (!g) return true;
  // The part of the view with blobs in it.
  const x0 = Math.max(v.x0, g.x0), y0 = Math.max(v.y0, g.y0), x1 = Math.min(v.x1, g.x1), y1 = Math.min(v.y1, g.y1);
  return x0 >= x1 || y0 >= y1 || (x0 >= c.x0 && y0 >= c.y0 && x1 <= c.x1 && y1 <= c.y1);
}

/** Where blobs can be: the box round the coloured nodes, grown by the reach of a spot. */
function graphBox(scene: Scene, states: Map<string, number>, k: number) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [id, s] of states) {
    if (s < 0) continue;
    const p = scene.pos.get(id);
    if (!p) continue;
    x0 = Math.min(x0, p.x);
    y0 = Math.min(y0, p.y);
    x1 = Math.max(x1, p.x);
    y1 = Math.max(y1, p.y);
  }
  if (!Number.isFinite(x0)) return undefined;
  const reach = 3 * Math.max(SIGMA_WORLD, SIGMA_MIN_PX / k) + Math.max(...CORE_PX) / k;
  return { x0: x0 - reach, y0: y0 - reach, x1: x1 + reach, y1: y1 + reach };
}

const kernels = new Map<number, Float32Array>();
/** exp(-d^2 / 2 sigma^2) on a square of side 2R+1, R = ceil(3 sigma), sigma in cells (rounded to a tenth). */
function kernel(sigma: number): Float32Array {
  const key = Math.round(sigma * 10);
  let kr = kernels.get(key);
  if (kr) return kr;
  const s = key / 10;
  const R = Math.ceil(3 * s);
  const n = 2 * R + 1;
  kr = new Float32Array(n * n);
  for (let y = -R; y <= R; y++) for (let x = -R; x <= R; x++) kr[(y + R) * n + x + R] = Math.exp(-(x * x + y * y) / (2 * s * s));
  if (kernels.size > 32) kernels.clear();
  kernels.set(key, kr);
  return kr;
}

function compute(
  scene: Scene,
  cam: Camera,
  pal: Palette,
  dark: boolean,
  states: Map<string, number>,
  key: string,
  view: { x0: number; y0: number; x1: number; y1: number },
  canvas: HTMLCanvasElement,
): Cache {
  const k = cam.k;
  // The view and a quarter of it on every side, cut to where blobs can be.
  const mx = (view.x1 - view.x0) / 4, my = (view.y1 - view.y0) / 4;
  let x0 = view.x0 - mx, y0 = view.y0 - my, x1 = view.x1 + mx, y1 = view.y1 + my;
  const g = graphBox(scene, states, k);
  if (g) {
    x0 = Math.max(x0, g.x0);
    y0 = Math.max(y0, g.y0);
    x1 = Math.min(x1, g.x1);
    y1 = Math.min(y1, g.y1);
  }
  if (!g || x0 >= x1 || y0 >= y1) [x0, y0, x1, y1] = [view.x0, view.y0, view.x0 + 1, view.y0 + 1];
  // Cell size in CSS px, then in layout units.
  const areaPx = (x1 - x0) * (y1 - y0) * k * k;
  const cellPx = Math.max(2, Math.sqrt(areaPx / MAX_CELLS));
  const cell = cellPx / k;
  const gw = Math.max(1, Math.ceil((x1 - x0) / cell));
  const gh = Math.max(1, Math.ceil((y1 - y0) / cell));
  x1 = x0 + gw * cell;
  y1 = y0 + gh * cell;
  const N = gw * gh;

  const sigma = Math.max(SIGMA_WORLD * k, SIGMA_MIN_PX) / cellPx;
  const kr = kernel(sigma);
  const R = Math.ceil(3 * (Math.round(sigma * 10) / 10));
  const n = 2 * R + 1;
  const dens: (Float32Array | undefined)[] = STATES.map(() => undefined);
  const cores: [number, number, number][] = [];
  for (const [id, s] of states) {
    if (s < 0) continue;
    const p = scene.pos.get(id);
    if (!p) continue;
    const cx = Math.round((p.x - x0) / cell), cy = Math.round((p.y - y0) / cell);
    if (cx < -R || cy < -R || cx >= gw + R || cy >= gh + R) continue;
    const d = (dens[s] ??= new Float32Array(N));
    const ya = Math.max(-R, -cy), yb = Math.min(R, gh - 1 - cy);
    const xa = Math.max(-R, -cx), xb = Math.min(R, gw - 1 - cx);
    for (let y = ya; y <= yb; y++) {
      const row = (cy + y) * gw + cx, krow = (y + R) * n + R;
      for (let x = xa; x <= xb; x++) d[row + x]! += kr[krow + x]!;
    }
    cores.push([cx, cy, s]);
  }

  // Per cell: total density, and the colour with the most weight.
  const total = new Float32Array(N);
  const label = new Int8Array(N).fill(-1);
  const best = new Float32Array(N);
  for (let s = 0; s < STATES.length; s++) {
    const d = dens[s];
    if (!d) continue;
    const w = WEIGHT[s]!;
    for (let i = 0; i < N; i++) {
      const v = d[i]!;
      if (v <= 0) continue;
      total[i]! += v;
      const vw = v * w;
      if (vw > best[i]!) {
        best[i] = vw;
        label[i] = s;
      }
    }
  }
  // Minimum representation: the core of each node is in the blob, and in its colour unless a stronger one is there.
  const coreField = THRESHOLD * 1.6;
  for (const [cx, cy, s] of cores) {
    const r = CORE_PX[s]! / cellPx;
    const ri = Math.ceil(r), r2 = r * r;
    for (let y = Math.max(-ri, -cy); y <= Math.min(ri, gh - 1 - cy); y++)
      for (let x = Math.max(-ri, -cx); x <= Math.min(ri, gw - 1 - cx); x++) {
        if (x * x + y * y > r2) continue;
        const i = (cy + y) * gw + cx + x;
        if (total[i]! < coreField) total[i] = coreField;
        if (s > label[i]!) label[i] = s;
      }
  }

  // Colour and alpha per cell. The edge is antialiased by distance: the density over its slope says how many cells a
  // cell lies inside or outside the threshold line.
  const colors = STATES.map((s) => rgb(s === "grey" ? pal.textMuted : s === "finished" ? pal.finished : pal.session[s] ?? pal.finished));
  const base = dark ? OPACITY.dark : OPACITY.light;
  const alphaOf = BOOST.map((b) => Math.min(1, base * b) * 255);
  if (canvas.width !== gw || canvas.height !== gh) {
    canvas.width = gw;
    canvas.height = gh;
  }
  const g2 = canvas.getContext("2d")!;
  const img = g2.createImageData(gw, gh);
  const px = img.data;
  for (let i = 0; i < N; i++) {
    const s = label[i]!;
    if (s < 0) continue;
    const f = total[i]!;
    const x = i % gw;
    const dx = (x + 1 < gw ? total[i + 1]! : f) - (x > 0 ? total[i - 1]! : f);
    const dy = (i + gw < N ? total[i + gw]! : f) - (i >= gw ? total[i - gw]! : f);
    const slope = Math.max(1e-4, Math.hypot(dx, dy) / 2);
    let t = 0.5 + (f - THRESHOLD) / slope / EDGE_CELLS;
    if (t <= 0) continue;
    if (t > 1) t = 1;
    const c = colors[s]!;
    const o = i * 4;
    px[o] = c[0];
    px[o + 1] = c[1];
    px[o + 2] = c[2];
    px[o + 3] = t * t * (3 - 2 * t) * alphaOf[s]!;
  }
  g2.putImageData(img, 0, 0);
  return { key, version: scene.version, k, x0, y0, x1, y1, canvas, at: performance.now() };
}

function rgb(hex: string): [number, number, number] {
  const v = parseInt(hex.slice(1, 7), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}
