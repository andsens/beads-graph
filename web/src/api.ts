// The core HTTP API of docs/contracts.md, section 2. Paths are relative so the view works under any prefix.
import type { Comment, Graph, Layout, Section, StoredPosition, Waypoint, Base } from "./types";

/** The whole graph, or with `repo` the part of it that belongs to that repository, as the JSON text the core
 *  sent: the caller compares it with the last one before parsing. */
export async function fetchGraphText(repo?: string): Promise<string> {
  const url = repo ? `api/graph?repo=${encodeURIComponent(repo)}` : "api/graph";
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url}: ${res.status}`);
  return res.text();
}

/** The archived issues and the edges between them (aim-fal.83.1), as graph JSON text. */
export async function fetchArchiveText(): Promise<string> {
  const res = await fetch("api/archive");
  if (!res.ok) throw new Error(`GET api/archive: ${res.status}`);
  return res.text();
}

/** Archives an issue with its subtree, or brings it back (`archived` false), as the user (aim-fal.83.1); with
 *  `dryRun` it only answers. Answers the IDs of the subtree and those of them still open; throws with the core's words
 *  when it refuses. */
export async function postArchive(id: string, archived: boolean, dryRun = false): Promise<{ ids: string[]; open: string[] }> {
  const res = await fetch("api/archive", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, archived, ...(dryRun ? { dryRun } : {}) }) });
  if (!res.ok) throw new Error((await res.text()).trim() || `POST api/archive: ${res.status}`);
  return (await res.json()) as { ids: string[]; open: string[] };
}

/** The stored layout. Throws when the core can't give it (an error, no answer, or not a layout): the caller keeps
 *  what it has and draws no stand-in positions of its own (aim-fal.68). */
export async function fetchLayout(): Promise<Layout> {
  const res = await fetch("api/layout");
  if (!res.ok) throw new Error(`GET api/layout: ${res.status}`);
  const body = (await res.json()) as Partial<Layout> | null;
  if (!body || typeof body !== "object" || (body.positions !== undefined && typeof body.positions !== "object")) {
    throw new Error("GET api/layout: not a layout");
  }
  return { positions: body.positions ?? {}, routes: body.routes ?? {} };
}

/** The sections placers defined (aim-fal.44); none when the core can't say. */
export async function fetchSections(): Promise<Section[]> {
  try {
    const res = await fetch("api/sections");
    return res.ok ? validSections(await res.json()) : [];
  } catch {
    return [];
  }
}

/** The highlights still showing (contract section 2), each with the seconds it has left; raw, for parseHighlight. */
export async function fetchHighlights(): Promise<unknown[]> {
  try {
    const res = await fetch("api/highlights");
    const list = res.ok ? ((await res.json()) as { highlights?: unknown })?.highlights : undefined;
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/** The locks the core holds (contract section 2, aim-fal.73), as `{"locks": [...]}`; undefined when it can't say. */
export async function fetchLocks(): Promise<unknown> {
  try {
    const res = await fetch("api/locks");
    return res.ok ? await res.json() : undefined;
  } catch {
    return undefined;
  }
}

/** Ends the highlight `id` in every view (contract section 2); gone already is fine. */
export async function dropHighlight(id: string): Promise<void> {
  try {
    await fetch(`api/highlights/${encodeURIComponent(id)}`, { method: "DELETE" });
  } catch {
    // The core is away: this view ended it all the same.
  }
}

/** The user is active on this view (`run`): the core counts held highlights down; or points at the log (not `run`):
 *  it holds them (contract section 2). */
export async function highlightCountdown(run: boolean): Promise<void> {
  try {
    await fetch("api/highlights/countdown", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ run }) });
  } catch {
    // The core is away: this view counts down all the same.
  }
}

/** Ends every highlight in every view (contract section 2). */
export async function dropHighlights(): Promise<void> {
  try {
    await fetch("api/highlights", { method: "DELETE" });
  } catch {
    // As above.
  }
}

function validSections(body: unknown): Section[] {
  const list = (body as { sections?: unknown } | null)?.sections;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (c): c is Section => !!c && typeof c.id === "string" && typeof c.label === "string" && Array.isArray(c.ids),
  );
}

/** What changed in the layout: positions set, or dropped (`null`). The view only reads it: agents place nodes
 *  (aim-fal.24). */
export type LayoutChange = Record<string, StoredPosition | null>;

export interface LayoutEvent {
  replace?: boolean;
  positions?: LayoutChange;
  /** Edge routes set, or dropped (`null`); with `replace`, all of them. */
  routes?: Record<string, Waypoint[] | null>;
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

/** The project bases (aim-fal.46); none when the core can't say. */
export async function fetchBases(): Promise<Base[]> {
  try {
    const res = await fetch("api/bases");
    if (!res.ok) return [];
    const list = ((await res.json()) as { bases?: unknown }).bases;
    if (!Array.isArray(list)) return [];
    return list.filter(
      (b): b is Base =>
        !!b && typeof b.id === "string" && typeof b.title === "string" && Array.isArray(b.outline) && b.outline.length >= 3 &&
        b.outline.every((p: unknown) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])),
    );
  } catch {
    return [];
  }
}

/** The project icons (aim-fal.46): root ID to SVG text, root ID to the base colour (`#rrggbb`) chosen with the icon,
 *  and root ID to its accent colour (`#rrggbb`, none for icons drawn before accents); empty when the core can't say. */
export async function fetchIcons(): Promise<{ icons: Map<string, string>; colors: Map<string, string>; accents: Map<string, string> }> {
  const strings = (v: unknown, ok: (s: string) => boolean = () => true) =>
    new Map(
      v && typeof v === "object"
        ? Object.entries(v as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string" && ok(e[1]))
        : [],
    );
  const hex = (c: string) => /^#[0-9a-f]{6}$/i.test(c);
  try {
    const res = await fetch("api/icons");
    if (!res.ok) return { icons: new Map(), colors: new Map(), accents: new Map() };
    const body = (await res.json()) as { icons?: unknown; colors?: unknown; accents?: unknown };
    return { icons: strings(body.icons), colors: strings(body.colors, hex), accents: strings(body.accents, hex) };
  } catch {
    return { icons: new Map(), colors: new Map(), accents: new Map() };
  }
}

/** Calls onChange after every `event: graph`, onLayout after every `event: layout`, onReload after every
 *  `event: reload` (dev mode: the view was rebuilt), onAttention with the data of every `event: attention`, and
 *  onSections with the sections of every `event: sections` (undefined: missed changes, fetch them). */
export function watchEvents(
  onChange: () => void,
  onLayout: (e: LayoutEvent | undefined) => void,
  onReload: () => void,
  onAttention?: (data: string) => void,
  onSections?: (sections: Section[] | undefined) => void,
  onHighlight?: (data: unknown) => void,
  onIcons?: () => void,
  /** `event: locks` (aim-fal.73): the locks whole, or undefined after a miss (fetch them with fetchLocks). */
  onLocks?: (data: unknown) => void,
): void {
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
    const part = (v: unknown) => v === undefined || (typeof v === "object" && v !== null);
    onLayout(e && typeof e === "object" && part(e.positions) && part(e.routes) ? e : undefined);
  });
  es.addEventListener("reload", () => onReload());
  if (onSections)
    es.addEventListener("sections", (ev) => {
      // Empty data: the client missed changes and fetches the sections whole.
      const data = (ev as MessageEvent<string>).data;
      let list: Section[] | undefined;
      try {
        list = data ? validSections(JSON.parse(data)) : undefined;
      } catch {
        list = undefined;
      }
      onSections(list);
    });
  if (onIcons) es.addEventListener("icons", () => onIcons());
  if (onLocks)
    es.addEventListener("locks", (ev) => {
      const data = (ev as MessageEvent<string>).data;
      try {
        onLocks(data ? JSON.parse(data) : undefined);
      } catch {
        onLocks(undefined);
      }
    });
  if (onAttention) es.addEventListener("attention", (ev) => onAttention((ev as MessageEvent<string>).data));
  if (onHighlight)
    es.addEventListener("highlight", (ev) => {
      try {
        onHighlight(JSON.parse((ev as MessageEvent<string>).data));
      } catch {
        // Not JSON: nothing to show.
      }
    });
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

/** Answers an open decision through the core (contract section 2): the text becomes a comment and the
 *  open-decision label comes off. Throws with the core's message when it refuses. */
export async function answerDecision(id: string, text: string): Promise<Comment> {
  const res = await fetch("api/decisions/answer", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, text }),
  });
  if (!res.ok) throw new Error((await res.text()).trim() || `POST api/decisions/answer: ${res.status}`);
  return (await res.json()) as Comment;
}

/** What the user may do with an issue's state now (contract section 2, aim-fal.75). */
export interface StatusOptions {
  status: string;
  /** The other statuses the core takes from here */
  targets: string[];
  close: boolean;
  reopen: boolean;
  /** The open issues that keep it from starting */
  blockers?: string[];
}

/** The status options of an issue; undefined when the core can't say. */
export async function fetchStatusOptions(id: string): Promise<StatusOptions | undefined> {
  try {
    const res = await fetch(`api/issues/status?id=${encodeURIComponent(id)}`);
    if (!res.ok) return undefined;
    return (await res.json()) as StatusOptions;
  } catch {
    return undefined;
  }
}

/** A write the user makes by hand through the core (aim-fal.75). Throws with the core's (br's) words when it
 *  refuses. */
async function issueWrite(path: string, body: Record<string, string>): Promise<void> {
  const res = await fetch(`api/issues/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error((await res.text()).trim() || `POST api/issues/${path}: ${res.status}`);
}

export const renameIssue = (id: string, title: string) => issueWrite("title", { id, title });
export const setIssueStatus = (id: string, status: string) => issueWrite("status", { id, status });
export const closeIssue = (id: string, reason: string) => issueWrite("close", { id, reason });
export const reopenIssue = (id: string, reason = "") => issueWrite("reopen", { id, reason });
