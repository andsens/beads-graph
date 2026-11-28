// The core HTTP API of docs/contracts.md, section 2. Paths are relative so the view works under any prefix.
import type { Graph, Layout } from "./types";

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

export async function putLayout(layout: Layout): Promise<void> {
  try {
    await fetch("api/layout", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(layout),
    });
  } catch {
    // Positions are a convenience; a failed write only costs the next load its animation start.
  }
}

/** Calls onChange after every `event: graph`, and onReload after every `event: reload` (dev mode: the view was rebuilt). */
export function watchEvents(onChange: () => void, onReload: () => void): void {
  if (typeof EventSource === "undefined") return;
  const es = new EventSource("api/events");
  es.addEventListener("graph", () => onChange());
  es.addEventListener("reload", () => onReload());
}
