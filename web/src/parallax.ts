// Faux depth (aim-e2ux): layers behind the nodes move less than the nodes as you pan and zoom, so they read as
// lying deeper. PARALLAX is the one amount to tune; `?parallax=0` in the URL turns it off to compare, and
// `?parallax=N` tries another amount (0 to 1). Only the drawing moves: the layout, the bases the core pushes with and
// the hit tests stay where they were, and a base title takes clicks where it was drawn.
import type { Camera } from "./camera";
import type { Point } from "./layout";

/** How far behind the nodes the dot grid lies: it pans at 1 - PARALLAX of the speed of the nodes and zooms by the
 *  power 1 - PARALLAX of their zoom. */
export const PARALLAX = 0.5; // Anders, after trying 0, 0.2 and 0.5: "At least .5"
/** Where the project bases lie between the nodes (0) and the grid (1). They have to stay round their nodes (their
 *  rim is only 30 units out), so they lie just behind the nodes. */
const BASE_DEPTH = 0.08;

export const parallax = readAmount(location.search);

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
  const f = parallax * BASE_DEPTH * Math.min(1, cam.k);
  const cx = cam.width / 2, cy = cam.height / 2;
  if (f === 0) return (p) => p;
  return (p) => ({ x: cx + (p.x - cx) * (1 - f), y: cy + (p.y - cy) * (1 - f) });
}
