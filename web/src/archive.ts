// The archive (aim-fal.83.1): issues labelled `archived` are left out of the main graph by the core; the archive
// search finds them, and picking one shows its archived epic alone, in a clean graph.
import type { Graph } from "./types";

/** The top of the archived tree that holds `id`: up its parents while they are archived too. */
export function topArchived(archive: Graph, id: string): string {
  const parent = new Map(archive.nodes.map((n) => [n.id, n.parent]));
  let top = id;
  const seen = new Set([top]);
  for (let p = parent.get(top); p && parent.has(p) && !seen.has(p); p = parent.get(top)) {
    top = p;
    seen.add(p);
  }
  return top;
}

/** `top` and every archived issue below it, with the edges between them; empty when `top` isn't archived. */
export function subtreeGraph(archive: Graph, top: string): Graph {
  const children = new Map<string, string[]>();
  for (const n of archive.nodes) if (n.parent) children.set(n.parent, [...(children.get(n.parent) ?? []), n.id]);
  const keep = new Set<string>();
  if (archive.nodes.some((n) => n.id === top)) {
    const stack = [top];
    while (stack.length) {
      const id = stack.pop()!;
      if (keep.has(id)) continue;
      keep.add(id);
      stack.push(...(children.get(id) ?? []));
    }
  }
  return {
    nodes: archive.nodes.filter((n) => keep.has(n.id)),
    edges: archive.edges.filter((e) => keep.has(e.from) && keep.has(e.to)),
  };
}
