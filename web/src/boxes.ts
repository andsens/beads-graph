// Work nodes as boxes with the title inside (aim-fal.25), a test behind `?nodes=box` on the same stored layout:
// tasks, features and epics are drawn as rounded rectangles of a fixed width per type, the title wrapped onto up to
// three lines inside; decisions stay diamonds. Zoomed out, a box drops its text and shrinks, as round nodes turn
// into dots. The core, the MCP tools and the overlap checks stay on radii.
import type { ModelNode } from "./model";

export const boxMode = new URLSearchParams(location.search).get("nodes") === "box";

/** Box widths in layout units, by type; a sun (a root with children) is wider. */
const WIDTH = { task: 60, feature: 70, epic: 82 } as const;
const SUN_EXTRA = 10;
/** The title inside, in layout units. */
export const FONT = 7;
const LINE = 8.5;
const PAD_X = 4;
const PAD_Y = 3.5;
const MAX_LINES = 3;
/** Below this screen size of the title font, a box drops its text and shrinks. */
const TEXT_MIN_PX = 6;
/** How far a box without text shrinks, from its full size. */
const SHRINK = 0.4;

export interface Box {
  /** Half width and half height on screen, in CSS pixels. */
  hw: number;
  hh: number;
  /** The title lines to draw inside, with the font size in pixels; none when zoomed out. */
  lines?: string[];
  fontPx?: number;
}

/** Drawn as a box: work nodes in box mode. Decisions (and satellites) stay diamonds. */
export function isBox(m: ModelNode): boolean {
  return boxMode && !m.satelliteOf && m.node.type !== "decision";
}

function width(m: ModelNode): number {
  const t = m.node.type;
  const w = t === "epic" ? WIDTH.epic : t === "feature" ? WIDTH.feature : WIDTH.task;
  return w + (!m.parent && m.children.length > 0 ? SUN_EXTRA : 0);
}

export function boxFont(px: number, big: boolean): string {
  return `${big ? "600 " : ""}${px.toFixed(2)}px system-ui, sans-serif`;
}

// Wrapped titles by width and title, measured once at the layout font size (text scales with the zoom).
let measure: CanvasRenderingContext2D | null = null;
const wrapped = new Map<string, string[]>();

function wrap(title: string, maxW: number, big: boolean): string[] {
  const key = `${maxW}|${big ? 1 : 0}|${title}`;
  let lines = wrapped.get(key);
  if (lines) return lines;
  if (!measure) measure = document.createElement("canvas").getContext("2d")!;
  measure.font = boxFont(FONT, big);
  const fits = (s: string) => measure!.measureText(s).width <= maxW;
  lines = [];
  let line = "";
  const words = title.split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    let word = words[i]!;
    const next = line ? `${line} ${word}` : word;
    if (fits(next)) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    line = "";
    // A word wider than the box is broken where it runs out.
    while (!fits(word)) {
      let n = word.length - 1;
      while (n > 1 && !fits(word.slice(0, n))) n--;
      lines.push(word.slice(0, n));
      word = word.slice(n);
    }
    line = word;
  }
  if (line) lines.push(line);
  if (lines.length > MAX_LINES) {
    // Cut after the last line, with an ellipsis that fits.
    let last = lines[MAX_LINES - 1]!;
    while (last && !fits(`${last}…`)) last = last.slice(0, -1);
    lines = [...lines.slice(0, MAX_LINES - 1), `${last.trimEnd()}…`];
  }
  if (wrapped.size > 5000) wrapped.clear();
  wrapped.set(key, lines);
  return lines;
}

/** A sun (a root with children) gets the bold title. */
export function boxIsBig(m: ModelNode): boolean {
  return !m.faded && !m.parent && m.children.length > 0;
}

/** A box on screen at zoom `k`: its full size with the title when the text is big enough to read, else shrunk. */
export function boxAt(m: ModelNode, k: number): Box {
  const w = width(m);
  const lines = wrap(m.node.title, w - 2 * PAD_X, boxIsBig(m));
  const h = 2 * PAD_Y + Math.max(1, lines.length) * LINE;
  const done = m.visual === "done" ? 0.9 : 1;
  if (FONT * k >= TEXT_MIN_PX) return { hw: (w / 2) * k * done, hh: (h / 2) * k * done, lines, fontPx: FONT * k * done };
  return { hw: Math.max(2, (w / 2) * k * SHRINK), hh: Math.max(1.5, (h / 2) * k * SHRINK) };
}

/** Line height of the title inside, in pixels at font size `px`. */
export function lineHeight(px: number): number {
  return (px * LINE) / FONT;
}

/** The path of a box around `c`, grown by `grow` pixels on every side. */
export function boxPath(ctx: CanvasRenderingContext2D, x: number, y: number, b: Box, grow = 0): void {
  const hw = b.hw + grow, hh = b.hh + grow;
  ctx.roundRect(x - hw, y - hh, 2 * hw, 2 * hh, Math.min(4 + grow, hh));
}

/** How far from the centre the box border is in direction (ux, uy), a unit vector: where an edge meets it. */
export function rimAlong(b: Box, ux: number, uy: number): number {
  const tx = Math.abs(ux) > 1e-6 ? b.hw / Math.abs(ux) : Infinity;
  const ty = Math.abs(uy) > 1e-6 ? b.hh / Math.abs(uy) : Infinity;
  return Math.min(tx, ty);
}
