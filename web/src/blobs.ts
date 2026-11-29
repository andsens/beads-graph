// Zoomed out, the status rings give way to colour blobs (aim-fal.36, variant A of Anders' choice): every node with a
// status colour spreads a soft spot in that colour, the spots add up and fade out softly into the background, and the
// result lies under the nodes as a translucent glow. Where colours meet they blend by density, the stronger states
// weighted more near a node of their own; every node keeps a small core of its own colour (the minimum
// representation), so a lone orange or red node in a purple cluster still shows at full zoom-out. Nodes out of the
// scope get faint blobs under the others; a moving ring becomes a pulse of the blob round its node.
//
// The blobs are computed on small canvases of their own (inside #blobs, under the scene canvas) that cover the view
// and some margin, and only when the graph, the colours or the zoom changed. A CSS transform puts them in place, so
// panning and redraws of the scene only move layers the compositor already has: drawn into the scene canvas instead,
// the upscaled image cost about 3 ms of raster per frame at 1380 nodes (headless Chromium, DPR 2), more than the
// rings it replaces. The pulses are CSS animations of their canvases' opacity, run by the compositor.
import type { Camera } from "./camera";
import type { ModelNode } from "./model";
import type { Scene } from "./scene";
import type { Palette } from "./theme";

/** Blob colours, from the weakest claim on an area to the strongest. */
const STATES = ["finished", "grey", "idle", "running", "waiting", "failed"] as const;
export type BlobState = (typeof STATES)[number];
const GREY = 1;
/** Weights in the mix of colours: near its own nodes a colour counts its density this many times (see CLAIM). */
const WEIGHT = [1, 2, 3, 4, 6, 8];
/** The fill opacity, and how much stronger the states that need you (or work) are drawn. */
const OPACITY = { light: 0.3, dark: 0.34 };
/** The purple of finished (closed) nodes, this much of the fill opacity: dimmer than the rest, so active work and the
 *  tinted project bases stand out (Anders, on aim-fal.36: "It's *a lot* of purple right now"; it was 1). Where purple
 *  meets another colour the opacities mix by density like the colours, so the blend stays seamless. */
const FINISHED_STRENGTH = 0.5;
const BOOST = [FINISHED_STRENGTH, 1, 1.6, 2.2, 2.2, 2.4];
/** Spot width: 26 layout units, never under 7 px on screen. */
const SIGMA_WORLD = 26;
const SIGMA_MIN_PX = 7;
/** The blob fades in over this range of density (a lone node peaks at 1): nothing below FADE_LO, the full colour from
 *  FADE_HI up, smoothstep on the logarithm between, so the edge melts into the background over about two sigma, also
 *  round dense clusters (Anders, on aim-fal.36: the threshold edge of b99db6b and before was hard). A lone node:
 *  95% at its centre, half at 1.45 sigma (where the old edge was), gone at 2.4 sigma. */
const FADE_LO = 0.06;
const FADE_HI = 1.6;
const LOG_LO = Math.log(FADE_LO), LOG_SPAN = Math.log(FADE_HI) - LOG_LO;
/** The weights count only near a colour's own nodes: they ease in from where its density is CLAIM_FROM (about 2.1
 *  sigma out) to CLAIM (0.75 sigma, 20 layout units, 5 px at fit); further out the colours share the area by density
 *  alone. Where colours meet, each cell mixes them in proportion to their weighted density (in field), so one colour
 *  passes into the next over one to two sigma (Anders, on aim-fal.36: 31e4fcd mixed by the fourth power, and green
 *  met purple at a visible seam). One orange node in a purple cluster still takes about one node of area: half its
 *  colour 24 to 39 layout units from its centre, by how dense the purple round it is (8b1c6a0 let it take far more). */
const CLAIM_FROM = 0.1;
const CLAIM = 0.75;
/** Minimum representation: a disk of the node colour around every node, of radius 14 layout units and never under
 *  4 CSS px, so a lone node still shows at fit; it fades out to 1.8 times that radius. */
const CORE_WORLD = 14;
const CORE_MIN_PX = 4;
/** Out of the scope (aim-fal.28): faint blobs, this much of the in-scope opacity, under the in-scope ones. */
const DIM_BLOB = 0.4;
/** Zoomed out, a moving ring pulses as its blob (Anders, on aim-fal.36): the node's own spot (fading in from density
 *  PULSE_AT / 3 to full at PULSE_AT * 1.6) brightens and dims by up to this opacity, once per period. A CSS animation on a canvas of its own does it, so the
 *  compositor runs it and the main thread draws nothing. */
const PULSE_AT = 0.5;
const PULSE: Partial<Record<BlobState, { ms: number; a: number }>> = {
  running: { ms: 2400, a: 0.45 },
  waiting: { ms: 1800, a: 0.6 },
  failed: { ms: 1100, a: 0.7 },
};

/** Flags on a node blob value, above the colour index. */
export const BLOB_DIM = 8;
export const BLOB_MOVING = 16;

/** Rings fade out and blobs in over this zoom band (smoothstep). */
const K_BLOBS = 0.38;
const K_RINGS = 1.19;

/** How much of the blobs shows at zoom `k`: 1 zoomed out, 0 from K_RINGS in. The rings show 1 minus this. */
export function blobMix(k: number): number {
  const t = Math.min(1, Math.max(0, (k - K_BLOBS) / (K_RINGS - K_BLOBS)));
  return 1 - t * t * (3 - 2 * t);
}

/** A node blob colour: its ring colour (waiting, failed, running, idle in blue, finished in purple; a closed node
 *  stays purple with an idle session, Anders on aim-fal.36); grey for in-progress nodes without a ring, blocked ones
 *  and undecided decisions, deferred ones too; none for the rest. */
export function blobState(m: ModelNode, ring: string | undefined): number {
  if (ring) return STATES.indexOf(ring as BlobState);
  if (m.visual === "active" || m.visual === "waiting") return GREY;
  if (m.node.type === "decision" && m.node.status !== "closed") return GREY;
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
  /** Layout coordinates the canvases cover, and their size in cells. */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  w: number;
  h: number;
  /** How many pulse canvases it uses. */
  pulses: number;
  at: number;
}

type View = { x0: number; y0: number; x1: number; y1: number };

export class Blobs {
  private cache?: Cache;
  private shown = "";
  private readonly base: HTMLCanvasElement;
  /** The pulse canvases, over the base layer, each with its own CSS animation; a pool, used from the start. */
  private readonly pulses: HTMLCanvasElement[] = [];

  /** `el`: the container, moved into place by a transform; the canvases are made inside it. */
  constructor(private readonly el: HTMLElement) {
    this.base = document.createElement("canvas");
    el.append(this.base);
  }

  /** Pulse canvas `i`, for colour `s`: made when needed, its period set, its phase that of the clock, so pulses of
   *  one colour beat together. */
  private pulse = (i: number, s: number): HTMLCanvasElement => {
    let c = this.pulses[i];
    if (!c) {
      c = document.createElement("canvas");
      c.className = "pulse";
      this.el.append(c);
      this.pulses.push(c);
    }
    const ms = PULSE[STATES[s]!]!.ms;
    if (c.dataset.ms !== String(ms) || c.style.display === "none") {
      c.dataset.ms = String(ms);
      c.style.animationDuration = `${ms}ms`;
      c.style.animationDelay = `${-(performance.now() % ms).toFixed(0)}ms`;
    }
    c.style.display = "block";
    return c;
  };

  hide(): void {
    if (this.shown === "none") return;
    this.el.style.display = "none";
    this.shown = "none";
  }

  /** Puts the blobs under the scene, at opacity `mix`. `states` holds each node blob colour with its BLOB_ flags
   *  (nodes without a colour left out). */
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
        c = this.cache = compute(scene, cam, pal, dark, states, key, view, this.base, this.pulse);
        this.pulses.forEach((p, i) => i >= c!.pulses && p.style.display !== "none" && (p.style.display = "none"));
      }
    }
    if (!c) return this.hide();
    const a = cam.toScreen({ x: c.x0, y: c.y0 });
    const scale = ((c.x1 - c.x0) * cam.k) / c.w;
    const transform = `translate(${a.x.toFixed(2)}px,${a.y.toFixed(2)}px) scale(${scale.toFixed(5)})`;
    const css = `${c.w}|${c.h}|${transform}|${mix.toFixed(3)}`;
    if (css === this.shown) return;
    const st = this.el.style;
    if (this.shown === "none" || !this.shown) st.display = "block";
    st.width = `${c.w}px`;
    st.height = `${c.h}px`;
    st.transform = transform;
    // The mix goes on each layer, not on the container: a container at part opacity is redrawn as a whole whenever a
    // pulse inside it changes.
    this.base.style.opacity = mix.toFixed(3);
    st.setProperty("--mix", mix.toFixed(3));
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
function covers(c: Cache, v: View, scene: Scene, states: Map<string, number>): boolean {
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
  for (const id of states.keys()) {
    const p = scene.pos.get(id);
    if (!p) continue;
    x0 = Math.min(x0, p.x);
    y0 = Math.min(y0, p.y);
    x1 = Math.max(x1, p.x);
    y1 = Math.max(y1, p.y);
  }
  if (!Number.isFinite(x0)) return undefined;
  const reach = 3 * Math.max(SIGMA_WORLD, SIGMA_MIN_PX / k) + Math.max(CORE_WORLD, CORE_MIN_PX / k);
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

/** The grid the fields are computed on. */
interface Grid {
  gw: number;
  gh: number;
  N: number;
  kr: Float32Array;
  R: number;
  /** Core radius, in cells. */
  core: number;
}

/** A node on the grid: its cell and colour index. */
type Spot = [number, number, number];

/** Sums the spots of each colour into a density field per colour (left undefined where a colour has no spot). */
/** Scratch buffers, kept between computes so a recompute allocates (and later collects) nothing: with a field of
 *  600k cells, fresh arrays cost as much as the work. */
const scratch: Float32Array[] = [];
function buffer(slot: number, n: number): Float32Array {
  let b = scratch[slot];
  if (!b || b.length < n) scratch[slot] = b = new Float32Array(Math.ceil(n * 1.25));
  const v = b.subarray(0, n);
  v.fill(0);
  return v;
}
/** Slots: one per colour for densities, one for the total. */
const TOTAL_SLOT = STATES.length;

function densities(g: Grid, spots: Spot[], pooled = false): (Float32Array | undefined)[] {
  const { gw, gh, N, kr, R } = g;
  const n = 2 * R + 1;
  const dens: (Float32Array | undefined)[] = STATES.map(() => undefined);
  for (const [cx, cy, s] of spots) {
    const d = (dens[s] ??= pooled ? buffer(s, N) : new Float32Array(N));
    const ya = Math.max(-R, -cy), yb = Math.min(R, gh - 1 - cy);
    const xa = Math.max(-R, -cx), xb = Math.min(R, gw - 1 - cx);
    for (let y = ya; y <= yb; y++) {
      const row = (cy + y) * gw + cx, krow = (y + R) * n + R;
      for (let x = xa; x <= xb; x++) d[row + x]! += kr[krow + x]!;
    }
  }
  return dens;
}

const smooth = (a: number, b: number, v: number) => {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Paints the blobs of `spots` over the image `px`: per cell the colours mixed by their weighted density, faded out by
 *  the total density, with the cores of the nodes on top. */
function field(g: Grid, spots: Spot[], colors: [number, number, number][], alphaOf: number[], px: Uint8ClampedArray): void {
  const { gw, gh, N } = g;
  const dens = densities(g, spots, true);
  const total = buffer(TOTAL_SLOT, N);
  for (const d of dens) if (d) for (let i = 0; i < N; i++) total[i]! += d[i]!;
  // Weighted density per colour, in place: the weight eases in near the colour's own nodes (CLAIM).
  const present = STATES.map((_, s) => s).filter((s) => dens[s]);
  for (const s of present) {
    const d = dens[s]!;
    const w1 = WEIGHT[s]! - 1;
    if (!w1) continue;
    for (let i = 0; i < N; i++) {
      const v = d[i]!;
      if (v <= CLAIM_FROM) continue;
      if (v >= CLAIM) d[i] = v * (w1 + 1);
      else {
        const t = (v - CLAIM_FROM) / (CLAIM - CLAIM_FROM);
        d[i] = v * (1 + w1 * t * t * (3 - 2 * t));
      }
    }
  }
  // Minimum representation: round each node, its colour takes over and the blob is there, fading out past the core.
  const coreField = FADE_HI;
  const r = g.core, ro = r * 1.8, ri = Math.ceil(ro), r2 = ro * ro;
  for (const [cx, cy, s] of spots) {
    const d = dens[s]!;
    for (let y = Math.max(-ri, -cy); y <= Math.min(ri, gh - 1 - cy); y++)
      for (let x = Math.max(-ri, -cx); x <= Math.min(ri, gw - 1 - cx); x++) {
        const q = x * x + y * y;
        if (q > r2) continue;
        const f = 1 - smooth(r, ro, Math.sqrt(q));
        if (f <= 0) continue;
        const i = (cy + y) * gw + cx + x;
        if (total[i]! < coreField * f) total[i] = coreField * f;
        d[i]! += 8 * f;
      }
  }
  for (let i = 0; i < N; i++) {
    const v = total[i]!;
    if (v <= FADE_LO) continue;
    let fade = 1;
    if (v < FADE_HI) {
      const t = (Math.log(v) - LOG_LO) / LOG_SPAN;
      fade = t * t * (3 - 2 * t);
    }
    let sum = 0, r0 = 0, g0 = 0, b0 = 0, a0 = 0;
    for (const s of present) {
      const v = dens[s]![i]!;
      if (v <= 0) continue;
      const c = colors[s]!;
      sum += v;
      r0 += v * c[0];
      g0 += v * c[1];
      b0 += v * c[2];
      a0 += v * alphaOf[s]!;
    }
    if (sum <= 0) continue;
    // Source over what is there (the dim blobs under the ones in scope).
    const a1 = (a0 / sum) * fade;
    const o = i * 4;
    const a2 = px[o + 3]! / 255;
    const a = a1 + a2 * (1 - a1);
    const w1 = a1 / a / sum, w2 = (a2 * (1 - a1)) / a;
    px[o] = r0 * w1 + px[o]! * w2;
    px[o + 1] = g0 * w1 + px[o + 1]! * w2;
    px[o + 2] = b0 * w1 + px[o + 2]! * w2;
    px[o + 3] = a * 255;
  }
}

function compute(
  scene: Scene,
  cam: Camera,
  pal: Palette,
  dark: boolean,
  states: Map<string, number>,
  key: string,
  view: View,
  canvas: HTMLCanvasElement,
  pulse: (i: number, s: number) => HTMLCanvasElement,
): Cache {
  const k = cam.k;
  // The view and a quarter of it on every side, cut to where blobs can be.
  const mx = (view.x1 - view.x0) / 4, my = (view.y1 - view.y0) / 4;
  let x0 = view.x0 - mx, y0 = view.y0 - my, x1 = view.x1 + mx, y1 = view.y1 + my;
  const gb = graphBox(scene, states, k);
  if (gb) {
    x0 = Math.max(x0, gb.x0);
    y0 = Math.max(y0, gb.y0);
    x1 = Math.min(x1, gb.x1);
    y1 = Math.min(y1, gb.y1);
  }
  if (!gb || x0 >= x1 || y0 >= y1) [x0, y0, x1, y1] = [view.x0, view.y0, view.x0 + 1, view.y0 + 1];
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
  const R = Math.ceil(3 * (Math.round(sigma * 10) / 10));
  const g: Grid = { gw, gh, N, kr: kernel(sigma), R, core: Math.max(CORE_WORLD * k, CORE_MIN_PX) / cellPx };

  // The nodes on the grid: in scope, out of it (dim), and those whose ring moves, by colour.
  const lit: Spot[] = [], dim: Spot[] = [], moving: Spot[] = [];
  for (const [id, v] of states) {
    const p = scene.pos.get(id);
    if (!p) continue;
    const cx = Math.round((p.x - x0) / cell), cy = Math.round((p.y - y0) / cell);
    if (cx < -R || cy < -R || cx >= gw + R || cy >= gh + R) continue;
    const spot: Spot = [cx, cy, v & 7];
    if (v & BLOB_DIM) dim.push(spot);
    else {
      lit.push(spot);
      if (v & BLOB_MOVING && PULSE[STATES[v & 7]!]) moving.push(spot);
    }
  }

  const colors = STATES.map((s) =>
    rgb(s === "grey" ? pal.textMuted : s === "finished" ? pal.finished : s === "idle" ? pal.ready : pal.session[s] ?? pal.finished),
  );
  const base = dark ? OPACITY.dark : OPACITY.light;
  const alphaOf = BOOST.map((b) => Math.min(1, base * b));

  // The base layer: the dim blobs, and the in-scope ones over them.
  if (canvas.width !== gw || canvas.height !== gh) {
    canvas.width = gw;
    canvas.height = gh;
  }
  const g2 = canvas.getContext("2d")!;
  const img = g2.createImageData(gw, gh);
  const px = img.data;
  if (dim.length) field(g, dim, colors, alphaOf.map((a) => a * DIM_BLOB), px);
  if (lit.length) field(g, lit, colors, alphaOf, px);
  g2.putImageData(img, 0, 0);

  // The pulse layers: the own spot of each node whose ring moves, on small canvases, one per group of nearby nodes of
  // one colour, each cut to the box round its spots. The compositor redraws an animated layer every frame: one the
  // size of the view per colour cost headless Chromium about half its frames.
  const reach = Math.ceil(Math.sqrt(2 * Math.log(3 / PULSE_AT)) * sigma) + 2;
  let used = 0;
  for (const grp of groups(moving, reach)) {
    const s = grp.spots[0]![2];
    const bx0 = Math.max(0, grp.x0), by0 = Math.max(0, grp.y0), bx1 = Math.min(gw, grp.x1), by1 = Math.min(gh, grp.y1);
    if (bx0 >= bx1 || by0 >= by1) continue;
    const pw = bx1 - bx0, ph = by1 - by0;
    const pg: Grid = { ...g, gw: pw, gh: ph, N: pw * ph };
    const d = densities(pg, grp.spots.map(([x, y]) => [x - bx0, y - by0, s] as Spot))[s]!;
    const pc = pulse(used++, s);
    if (pc.width !== pw || pc.height !== ph) {
      pc.width = pw;
      pc.height = ph;
    }
    Object.assign(pc.style, { left: `${bx0}px`, top: `${by0}px`, width: `${pw}px`, height: `${ph}px` });
    const pctx = pc.getContext("2d")!;
    const pimg = pctx.createImageData(pw, ph);
    const pp = pimg.data;
    const c = colors[s]!, amax = PULSE[STATES[s]!]!.a * 255;
    for (let i = 0; i < pg.N; i++) {
      const t = smooth(PULSE_AT / 3, PULSE_AT * 1.6, d[i]!);
      if (t <= 0) continue;
      const o = i * 4;
      pp[o] = c[0];
      pp[o + 1] = c[1];
      pp[o + 2] = c[2];
      pp[o + 3] = t * amax;
    }
    pctx.putImageData(pimg, 0, 0);
  }
  return { key, version: scene.version, k, x0, y0, x1, y1, w: gw, h: gh, pulses: used, at: performance.now() };
}

/** Spots of one colour whose boxes (the spot grown by `reach` cells) overlap, merged into groups. */
function groups(spots: Spot[], reach: number): { spots: Spot[]; x0: number; y0: number; x1: number; y1: number }[] {
  let gs = spots.map((sp) => ({ spots: [sp], x0: sp[0] - reach, y0: sp[1] - reach, x1: sp[0] + reach + 1, y1: sp[1] + reach + 1 }));
  for (let merged = true; merged; ) {
    merged = false;
    const out: typeof gs = [];
    for (const g of gs) {
      const o = out.find((h) => h.spots[0]![2] === g.spots[0]![2] && h.x0 < g.x1 && g.x0 < h.x1 && h.y0 < g.y1 && g.y0 < h.y1);
      if (!o) {
        out.push(g);
        continue;
      }
      o.spots.push(...g.spots);
      o.x0 = Math.min(o.x0, g.x0);
      o.y0 = Math.min(o.y0, g.y0);
      o.x1 = Math.max(o.x1, g.x1);
      o.y1 = Math.max(o.y1, g.y1);
      merged = true;
    }
    gs = out;
  }
  return gs;
}

function rgb(hex: string): [number, number, number] {
  const v = parseInt(hex.slice(1, 7), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}
