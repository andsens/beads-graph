// Faux depth (aim-e2ux): layers behind the nodes move less than the nodes as you pan and zoom, so they read as
// lying deeper. PARALLAX is the one amount to tune; `?parallax=0` in the URL turns it off to compare, and
// `?parallax=N` tries another amount (0 to 1). Deepest first: grid, project icons, bases, then the nodes. Only the
// drawing moves: the layout, the bases the core pushes with and the hit tests stay where they were, and a base title
// takes clicks where it was drawn.
import type { Camera } from "./camera";
import type { Point } from "./layout";

/** How far behind the nodes the dot grid lies: it pans at 1 - PARALLAX of the speed of the nodes and zooms by the
 *  power 1 - PARALLAX of their zoom. */
export const PARALLAX = 0.5; // Anders, after trying 0, 0.2 and 0.5: "At least .5"
/** Where the project bases lie between the nodes (0) and the grid (1). They have to stay round their nodes (their
 *  rim is only 30 units out), so they lie just behind the nodes. */
const BASE_DEPTH = 0.08;
/** Where the project icons lie: deeper than their bases (Anders, 2026-11-29: "could the icons be further away than
 *  the colored base?"), between base and grid, so an icon drifts within its base as you pan. */
let iconDepth = 0.3;

export let parallax = readAmount(location.search);

/** Dev sliders (aim-e2ux, Anders: "two sliders for the distance from nodes to background, to icon"): the grid
 *  amount and the icon depth, tried live. */
export function depths(): { grid: number; icon: number } {
  return { grid: parallax, icon: iconDepth };
}
export function setDepths(d: { grid?: number; icon?: number }): void {
  if (d.grid !== undefined) parallax = Math.max(0, Math.min(1, d.grid));
  if (d.icon !== undefined) iconDepth = Math.max(0, Math.min(1, d.icon));
}

function readAmount(search: string): number {
  const v = new URLSearchParams(search).get("parallax");
  const n = v === null || v === "" ? NaN : Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : PARALLAX;
}

/** The grid: how much slower than the nodes it pans, and its zoom for a camera zoom of k. */
export function gridPan(): number {
  return 1 - parallax;
}
export function gridZoom(k: number): number {
  return Math.pow(k, 1 - parallax);
}

/** Maps screen points of the node layer to the base layer: drawn smaller about the centre of the window, as a
 *  layer farther away in perspective, so it pans a little slower than the nodes. Zoomed out it shrinks less, in
 *  step with the rim of a base on screen, so a base never leaves its nodes. */
export function baseLayer(cam: Camera): (p: Point) => Point {
  return layerAt(cam, BASE_DEPTH);
}

/** The same for the icon layer, deeper than the bases, and how much smaller things on it are drawn. */
export function iconLayer(cam: Camera): { map: (p: Point) => Point; scale: number } {
  return { map: layerAt(cam, iconDepth), scale: 1 - parallax * iconDepth * Math.min(1, cam.k) };
}

function layerAt(cam: Camera, depth: number): (p: Point) => Point {
  const f = parallax * depth * Math.min(1, cam.k);
  const cx = cam.width / 2, cy = cam.height / 2;
  if (f === 0) return (p) => p;
  return (p) => ({ x: cx + (p.x - cx) * (1 - f), y: cy + (p.y - cy) * (1 - f) });
}
