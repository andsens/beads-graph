// Work nodes as boxes with the title inside (aim-fal.25): tasks, features and epics are drawn as rounded rectangles
// of a fixed width per type, the title wrapped onto up to three lines inside; decisions are diamonds. A box keeps its
// true size at every zoom (Anders on aim-fal.25, 2026-11-30); only its content simplifies: zoomed out its title shrinks
// with it, at true scale, past readable size down to the plain step (Anders, 2026-12-01: "Mush is the point (kind
// of)"), and further out it is drawn as a plain filled rectangle (render.ts). The core wraps titles with the same width table and the same rule
// (src/boxes.rs), so its overlap checks and placement see the boxes drawn here.
import type { ModelNode } from "./model";
import metrics from "./box-metrics.json" with { type: "json" };

/** Box widths in layout units, by type; a sun (the top of a tree with children) is wider. */
const WIDTH = { task: 60, feature: 70, epic: 82 } as const;
const SUN_EXTRA = 10;
/** The title inside, in layout units. */
export const FONT = 7;
const LINE = 8.5;
const PAD_X = 4;
const PAD_Y = 3.5;
const MAX_LINES = 3;
/** A done box is drawn this much smaller. */
const DONE_SCALE = 0.9;
/** Below this screen size the title no longer reads, and labels treat the box as empty (render.ts). Text is readable
 *  down to about 6 px; one zoom step past that (the zoom keys and buttons go by 0.8) still counts. The title stays in
 *  the box below it, at true scale, until boxes turn plain (boxPlain). */
const TEXT_MIN_PX = 6 * 0.8;

export interface Box {
  /** Half width and half height on screen, in CSS pixels. */
  hw: number;
  hh: number;
  /** The title lines to draw inside, with the font size in pixels; none when zoomed out. */
  lines?: string[];
  fontPx?: number;
  /** The width a line may take on screen, in CSS pixels. */
  maxW?: number;
  /** The lines are drawn at true scale, too small to read (below TEXT_MIN_PX): labels go by the box as by an empty one. */
  small?: boolean;
  /** A collapsed idea (aim-fal.55): the side of its icon on screen, on the left; the title lines go right of it. */
  icon?: number;
}

/** Drawn as a box: every node but decisions (and the decisions that hang off a node as satellites). */
export function isBox(m: ModelNode): boolean {
  return !!m.collapsed || (!m.satelliteOf && m.node.type !== "decision");
}

/** A collapsed idea (aim-fal.55): the project icon on the left, COLLAPSED_ICON square, and the root's title beside it,
 *  bold, wrapped as in a sun epic box. Mirrors `collapsed_size` in src/boxes.rs; the core sends the size it works out
 *  with each collapsed base. */
export const COLLAPSED_ICON = 22;
const COLLAPSED_TEXT = WIDTH.epic + SUN_EXTRA - 2 * PAD_X;

/** The full size of a collapsed idea in layout units, as `collapsed_size` in src/boxes.rs works it out. The view needs
 *  it for an idea collapsed by hand (aim-fal.55), which the core doesn't count as collapsed. */
export function collapsedSize(title: string): { width: number; height: number } {
  const lines = Math.max(1, wrap(title, COLLAPSED_TEXT, true).length);
  return { width: PAD_X + COLLAPSED_ICON + PAD_X + COLLAPSED_TEXT + PAD_X, height: Math.max(2 * PAD_Y + lines * LINE, COLLAPSED_ICON + 2 * PAD_Y) };
}

function width(m: ModelNode): number {
  const t = m.node.type;
  const w = t === "epic" ? WIDTH.epic : t === "feature" ? WIDTH.feature : WIDTH.task;
  return w + (m.sun ? SUN_EXTRA : 0);
}

export function boxFont(px: number, big: boolean): string {
  return `${big ? "600 " : ""}${px.toFixed(2)}px system-ui, sans-serif`;
}

/** The width of `s` in layout units at the title font, by the table the core shares (box-metrics.json). */
function textWidth(s: string, bold: boolean): number {
  const table = bold ? metrics.bold : metrics.normal;
  let w = 0;
  for (const ch of s) {
    const i = ch.codePointAt(0)!;
    w += i >= 0x20 && i < 0x7f ? table[i - 0x20]! : metrics.other;
  }
  return w * FONT;
}

// Wrapped titles by width and title.
const wrapped = new Map<string, string[]>();

/** `title` wrapped to lines of at most `maxW` layout units: greedy by words, a word wider than a line broken where it
 *  runs out, at most three lines with an ellipsis on the last when cut. Mirrors `wrap` in src/boxes.rs. */
export function wrap(title: string, maxW: number, bold: boolean): string[] {
  const key = `${maxW}|${bold ? 1 : 0}|${title}`;
  let lines = wrapped.get(key);
  if (lines) return lines;
  const fits = (s: string) => textWidth(s, bold) <= maxW;
  lines = [];
  let line = "";
  for (const w of title.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${w}` : w;
    if (fits(next)) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    line = "";
    // A word wider than the box is broken where it runs out.
    let word = Array.from(w);
    while (word.length > 1 && !fits(word.join(""))) {
      let n = word.length - 1;
      while (n > 1 && !fits(word.slice(0, n).join(""))) n--;
      lines.push(word.slice(0, n).join(""));
      word = word.slice(n);
    }
    line = word.join("");
  }
  if (line) lines.push(line);
  if (lines.length > MAX_LINES) {
    // Cut after the last line, with an ellipsis that fits.
    let last = Array.from(lines[MAX_LINES - 1]!);
    while (last.length && !fits(`${last.join("")}…`)) last.pop();
    lines = [...lines.slice(0, MAX_LINES - 1), `${last.join("").trimEnd()}…`];
  }
  if (wrapped.size > 5000) wrapped.clear();
  wrapped.set(key, lines);
  return lines;
}

/** A sun (the top of a tree with children) gets the bold title, unless faded. The lines are wrapped bold either way,
 *  so a box keeps its size when it fades. */
export function boxIsBig(m: ModelNode): boolean {
  return !m.faded && m.sun;
}

/** Whether a box's title reads at zoom `k`; below this step it is drawn smaller than reads, until boxes turn plain. */
export function boxTextShows(k: number): boolean {
  return FONT * k >= TEXT_MIN_PX;
}

/** Below this half height on screen of a box of one line, every box is drawn plain: a filled rectangle at its true
 *  size, batched by colour (render.ts). By zoom, so all boxes turn plain at once, whatever their lines or state. */
const PLAIN_PX = 2.6;
const ONE_LINE_HALF = PAD_Y + LINE / 2;

/** Whether boxes are drawn as plain filled rectangles at zoom `k`. */
export function boxPlain(k: number): boolean {
  return ONE_LINE_HALF * k < PLAIN_PX;
}

/** Whether a box holds its title at zoom `k`: readable or not, down to the plain step. */
export function boxHoldsText(k: number): boolean {
  return !boxPlain(k);
}

/** The title fields of a box at zoom `k` (scaled by `s` for a done box): none once boxes turn plain. */
function title(lines: string[], k: number, s: number, inner: number): Partial<Box> {
  if (!boxHoldsText(k)) return {};
  const t = { lines, fontPx: FONT * k * s, maxW: inner * k * s };
  return boxTextShows(k) ? t : { ...t, small: true };
}

/** A box on screen at zoom `k`: its true size at every zoom, with the title, at true scale, until boxes turn plain. */
export function boxAt(m: ModelNode, k: number): Box {
  if (m.collapsed) {
    const { w, h } = m.collapsed;
    const lines = wrap(m.node.title, COLLAPSED_TEXT, true);
    // Its icon shows at every zoom, so the node stays recognisable; the title as in other boxes.
    return { hw: (w / 2) * k, hh: (h / 2) * k, icon: COLLAPSED_ICON * k, ...title(lines, k, 1, COLLAPSED_TEXT) };
  }
  const w = width(m);
  const inner = w - 2 * PAD_X;
  const lines = wrap(m.node.title, inner, m.sun);
  const h = 2 * PAD_Y + Math.max(1, lines.length) * LINE;
  const done = m.visual === "done" ? DONE_SCALE : 1;
  return { hw: (w / 2) * k * done, hh: (h / 2) * k * done, ...title(lines, k, done, inner) };
}

/** Line height of the title inside, in pixels at font size `px`. */
export function lineHeight(px: number): number {
  return (px * LINE) / FONT;
}

/** The path of a box around `c`, grown by `grow` pixels on every side. */
export function boxPath(ctx: CanvasRenderingContext2D, x: number, y: number, b: Box, grow = 0, corner = 4 + grow): void {
  const hw = b.hw + grow, hh = b.hh + grow;
  ctx.roundRect(x - hw, y - hh, 2 * hw, 2 * hh, Math.min(corner, hh));
}

/** How far from the centre the box border is in direction (ux, uy), a unit vector: where an edge meets it. */
export function rimAlong(b: Box, ux: number, uy: number): number {
  const tx = Math.abs(ux) > 1e-6 ? b.hw / Math.abs(ux) : Infinity;
  const ty = Math.abs(uy) > 1e-6 ? b.hh / Math.abs(uy) : Infinity;
  return Math.min(tx, ty);
}
