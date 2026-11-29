// The core HTTP API of docs/contracts.md, section 2. Paths are relative so the view works under any prefix.
import type { Comment, Graph, Layout, StoredPosition } from "./types";

/** The whole graph, or with `repo` the part of it that belongs to that repository, as the JSON text the core
 *  sent: the caller compares it with the last one before parsing. */
export async function fetchGraphText(repo?: string): Promise<string> {
  const url = repo ? `api/graph?repo=${encodeURIComponent(repo)}` : "api/graph";
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url}: ${res.status}`);
  return res.text();
}

export async function fetchLayout(): Promise<Layout> {
  try {
    const res = await fetch("api/layout");
    if (!res.ok) return { positions: {} };
    const body = (await res.json()) as Layout;
    return { positions: body.positions ?? {} };
  } catch {
    return { positions: {} };
  }
}

/** What changed in the layout: positions set, or dropped (`null`). */
export type LayoutChange = Record<string, StoredPosition | null>;

/** Sends only what this view changed (contract section 2): agents place nodes through the core too, and a whole-map
 *  PUT would write this view's older positions over theirs. */
export async function patchLayout(positions: LayoutChange): Promise<boolean> {
  try {
    const res = await fetch("api/layout", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ positions }),
    });
    return res.ok;
  } catch {
    // Positions are a convenience; a failed write is tried again with the next change.
    return false;
  }
}

/** An `event: layout` (contract section 2): a change to apply, the whole layout (`replace`), or undefined when the
 *  view missed changes and fetches the layout whole. */
export interface LayoutEvent {
  replace?: boolean;
  positions: LayoutChange;
}

/** The graph's br workspace and the repository it is in (contract section 2); empty when the core can't say. */
export async function fetchWorkspace(): Promise<{ dir?: string; repo?: string }> {
  try {
    const res = await fetch("api/workspace");
    return res.ok ? ((await res.json()) as { dir?: string; repo?: string }) : {};
  } catch {
    return {};
  }
}

export interface StoredCamera {
  x: number;
  y: number;
  zoom: number;
}

/** Where this view was left (contract section 2); undefined when none is stored or the core can't say. */
export async function fetchCamera(view: string): Promise<StoredCamera | undefined> {
  try {
    const res = await fetch(`api/camera?view=${encodeURIComponent(view)}`);
    if (!res.ok) return undefined;
    const c = (await res.json()) as StoredCamera;
    return [c.x, c.y, c.zoom].every(Number.isFinite) && c.zoom > 0 ? c : undefined;
  } catch {
    return undefined;
  }
}

/** Stores the camera of this view; keepalive lets it finish while the page goes away. */
export function putCamera(view: string, c: StoredCamera, keepalive = false): void {
  void fetch(`api/camera?view=${encodeURIComponent(view)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(c),
    keepalive,
  }).catch(() => {});
}

/** Calls onChange after every `event: graph`, onLayout after every `event: layout`, and onReload after every
 *  `event: reload` (dev mode: the view was rebuilt). */
export function watchEvents(onChange: () => void, onLayout: (e: LayoutEvent | undefined) => void, onReload: () => void): void {
  if (typeof EventSource === "undefined") return;
  const es = new EventSource("api/events");
  es.addEventListener("graph", () => onChange());
  es.addEventListener("layout", (ev) => {
    let e: LayoutEvent | undefined;
    try {
      const data = (ev as MessageEvent<string>).data;
      e = data ? (JSON.parse(data) as LayoutEvent) : undefined;
    } catch {
      e = undefined;
    }
    onLayout(e && typeof e.positions === "object" && e.positions ? e : undefined);
  });
  es.addEventListener("reload", () => onReload());
}

/** The comments on an issue, oldest first (contract section 2); undefined when the core can't say. */
export async function fetchComments(id: string): Promise<Comment[] | undefined> {
  try {
    const res = await fetch(`api/comments?id=${encodeURIComponent(id)}`);
    if (!res.ok) return undefined;
    const body = (await res.json()) as { comments?: Comment[] };
    return Array.isArray(body.comments) ? body.comments : undefined;
  } catch {
    return undefined;
  }
}

/** Files a comment through the core; `steering` marks a message held back from a session. Throws with the core's
 *  answer when it refuses. */
export async function postComment(id: string, text: string, steering: boolean): Promise<Comment> {
  const res = await fetch("api/comments", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, text, steering }),
  });
  if (!res.ok) throw new Error((await res.text()).trim() || `POST api/comments: ${res.status}`);
  return (await res.json()) as Comment;
}
