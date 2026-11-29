// The dev-mode marker tool (contract section 2): with the marker active, a click on the canvas opens a text box;
// the note goes to POST /api/dev/annotations with the node under it, layout coordinates and the view's URL.
// GET answers the open notes in dev mode and 404 otherwise: the view learns its mode from it and shows the notes
// as pins, each riding along with its node.
import type { Point } from "./layout";

export interface Note {
  id: string;
  text: string;
  nodeId: string | null;
  x: number;
  y: number;
  /** Offset from the node at the time of the note, so the marker moves with it. */
  dx?: number;
  dy?: number;
}

/** The open notes in dev mode; undefined without dev mode (the endpoint answers 404). */
export async function fetchNotes(): Promise<Note[] | undefined> {
  try {
    const res = await fetch("api/dev/annotations");
    if (!res.ok) return undefined;
    const body = (await res.json()) as { annotations?: Note[] };
    return (body.annotations ?? []).filter((n) => typeof n.id === "string" && Number.isFinite(n.x) && Number.isFinite(n.y));
  } catch {
    return undefined;
  }
}

export async function postNote(text: string, nodeId: string | null, p: Point): Promise<string> {
  const res = await fetch("api/dev/annotations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, nodeId, x: round(p.x), y: round(p.y), url: location.href }),
  });
  if (!res.ok) throw new Error(`POST api/dev/annotations: ${res.status}`);
  const body = (await res.json()) as { id?: string };
  return body.id ?? "?";
}

function round(v: number): number {
  return Math.round(v * 10) / 10;
}

/** The text box at a spot on screen. Resolves with the text, or undefined when cancelled. */
export function askNote(host: HTMLElement, sx: number, sy: number, label: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const box = document.createElement("div");
    box.className = "note-box";
    const head = document.createElement("div");
    head.className = "muted small";
    head.textContent = label;
    const ta = document.createElement("textarea");
    ta.rows = 3;
    ta.placeholder = "What should change here? (Ctrl+Enter sends, Esc cancels)";
    const row = document.createElement("div");
    row.className = "note-actions";
    const cancel = document.createElement("button");
    cancel.className = "secondary";
    cancel.textContent = "Cancel";
    const send = document.createElement("button");
    send.textContent = "Send";
    row.append(cancel, send);
    box.append(head, ta, row);
    host.append(box);
    // Keep the box on screen.
    const w = 300, h = 150;
    box.style.left = `${Math.max(8, Math.min(sx + 12, innerWidth - w - 8))}px`;
    box.style.top = `${Math.max(8, Math.min(sy + 12, innerHeight - h - 8))}px`;
    ta.focus();
    const done = (v: string | undefined) => {
      box.remove();
      resolve(v);
    };
    cancel.addEventListener("click", () => done(undefined));
    send.addEventListener("click", () => ta.value.trim() && done(ta.value.trim()));
    ta.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") done(undefined);
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && ta.value.trim()) {
        e.preventDefault();
        done(ta.value.trim());
      }
    });
  });
}
