import type { ThemeMode } from "./types";

export interface Palette {
  bg: string;
  /** The background texture (aim-fal.30): grid dots; the vignette is CSS (--vignette). */
  gridDot: string;
  text: string;
  textMuted: string;
  edgeTree: string;
  edgeBlocks: string;
  /** A blocks edge and its arrow at rest (aim-fal.38): clearly above the faint parent links, below the hovered or
   *  selected emphasis in edgeBlocks; readable on a tinted project base. */
  edgeBlocksRest: string;
  edgeRelated: string;
  done: string;
  active: string;
  ready: string;
  waiting: string;
  deferred: string;
  /** Full-size nodes in the grey states (aim-fal.19): done filled with a border, blocked and open decisions
   *  hollow with a solid border, deferred hollow with a dashed one; each border stands out from the background. */
  /** The ring of a finished node (aim-fal.36): a closed issue, or a node whose session is done. */
  finished: string;
  doneFill: string;
  doneStroke: string;
  waitingStroke: string;
  deferredStroke: string;
  me: string;
  selection: string;
  /** Where a placer looks (aim-fal.34): its viewfinder frame, the rings on nodes it moves, its edge band. */
  attention: string;
  /** Section frames (aim-fal.44): a light fill and border behind their nodes, the label at the top edge. */
  /** Project bases (aim-fal.46): a neutral placeholder until their colour is decided. */
  baseFill: string;
  baseStroke: string;
  sectionFill: string;
  sectionStroke: string;
  session: Record<string, string>;
  minimapView: string;
}

export const palettes: Record<ThemeMode, Palette> = {
  light: {
    bg: "#f6f5f1",
    gridDot: "rgba(40,45,60,0.22)",
    text: "#22252b",
    textMuted: "#6b7280",
    edgeTree: "rgba(60,64,72,0.20)",
    edgeBlocks: "#4b5563",
    edgeBlocksRest: "rgba(55,65,81,0.7)",
    edgeRelated: "#9ca3af",
    done: "#a3a9b3",
    active: "#7c3aed",
    ready: "#2563eb",
    waiting: "#6b7280",
    deferred: "#a8adb6",
    finished: "#8250df",
    doneFill: "#c3c8cf",
    doneStroke: "#6f7682",
    waitingStroke: "#4b5260",
    deferredStroke: "#8a909b",
    me: "#ea580c",
    selection: "#111827",
    attention: "#0891b2",
    baseFill: "rgba(70,80,100,0.075)",
    baseStroke: "rgba(70,80,100,0.2)",
    sectionFill: "rgba(40,45,60,0.035)",
    sectionStroke: "rgba(40,45,60,0.17)",
    session: { running: "#16a34a", waiting: "#ea580c", idle: "#9ca3af", failed: "#dc2626", done: "#0d9488" },
    minimapView: "rgba(37,99,235,0.18)",
  },
  dark: {
    bg: "#14161b",
    gridDot: "rgba(220,228,240,0.13)",
    text: "#e5e7eb",
    textMuted: "#9ca3af",
    edgeTree: "rgba(220,225,235,0.16)",
    edgeBlocks: "#cbd5e1",
    edgeBlocksRest: "rgba(203,213,225,0.72)",
    edgeRelated: "#6b7280",
    done: "#4b5563",
    active: "#a78bfa",
    ready: "#60a5fa",
    waiting: "#9ca3af",
    deferred: "#5b616c",
    finished: "#a371f7",
    doneFill: "#4a5261",
    doneStroke: "#a7afbc",
    waitingStroke: "#c3c9d2",
    deferredStroke: "#7f8693",
    me: "#fb923c",
    selection: "#f9fafb",
    attention: "#22d3ee",
    baseFill: "rgba(200,210,230,0.06)",
    baseStroke: "rgba(200,210,230,0.17)",
    sectionFill: "rgba(220,228,240,0.035)",
    sectionStroke: "rgba(220,228,240,0.15)",
    session: { running: "#4ade80", waiting: "#fb923c", idle: "#6b7280", failed: "#f87171", done: "#2dd4bf" },
    minimapView: "rgba(96,165,250,0.20)",
  },
};
