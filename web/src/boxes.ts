// Work nodes as boxes with the title inside (aim-fal.25): tasks, features and epics are drawn as rounded rectangles
// of a fixed width per type, the title wrapped onto up to three lines inside; decisions are diamonds. Zoomed out, a
// box first shows its title lines as bars (one zoom step), then drops them and shrinks. The core wraps titles with the
// same width table and the same rule (src/boxes.rs), so its overlap checks and placement see the boxes drawn here.
import type { ModelNode } from "./model";
import metrics from "./box-metrics.json";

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
/** Below this screen size of the title font, a box drops its text and shrinks. */
const TEXT_MIN_PX = 6;
/** One zoom step (the zoom keys and buttons go by 0.8) below TEXT_MIN_PX, a box keeps its size and shows its title
 *  lines as bars, so it still reads as text here; below that, it shrinks. */
const GREEK_MIN_PX = TEXT_MIN_PX * 0.8;
/** How far a box without text shrinks, from its full size. */
const SHRINK = 0.4;

export interface Box {
  /** Half width and half height on screen, in CSS pixels. */
  hw: number;
  hh: number;
  /** The title lines to draw inside, with the font size in pixels; none when zoomed out. */
  lines?: string[];
  fontPx?: number;
  /** The width a line may take on screen, in CSS pixels. */
  maxW?: number;
  /** The lines are too small to read: drawn as bars the length of each line. */
  greek?: boolean;
}

/** Drawn as a box: every node but decisions (and the decisions that hang off a node as satellites). */
export function isBox(m: ModelNode): boolean {
  return !m.satelliteOf && m.node.type !== "decision";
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
export function textWidth(s: string, bold: boolean): number {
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

/** A box on screen at zoom `k`: its full size with the title when the text is big enough to read, one zoom step out
 *  with the title as bars, else shrunk. */
export function boxAt(m: ModelNode, k: number): Box {
  const w = width(m);
  const inner = w - 2 * PAD_X;
  const lines = wrap(m.node.title, inner, m.sun);
  const h = 2 * PAD_Y + Math.max(1, lines.length) * LINE;
  const done = m.visual === "done" ? DONE_SCALE : 1;
  const px = FONT * k;
  if (px >= GREEK_MIN_PX) {
    const greek = px < TEXT_MIN_PX || undefined;
    return { hw: (w / 2) * k * done, hh: (h / 2) * k * done, lines, fontPx: px * done, maxW: inner * k * done, greek };
  }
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
