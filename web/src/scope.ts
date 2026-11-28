// scope=idea (contract section 3): one issue's system alone. The issue is the sun, with its descendants and the
// decisions that govern any of them; every other node that shares an edge with the system comes along faded.
import { buildModel } from "./model";
import type { Graph, GraphNode } from "./types";

export interface Slice {
  graph: Graph;
  faded: Set<string>;
}

export function ideaSlice(g: Graph, id: string, me: string): Slice {
  const full = buildModel(g, me);
  if (!full.nodes.has(id)) throw new Error(`No issue ${id} in the graph.`);
  const system = new Set<string>();
  const visit = (n: string) => {
    system.add(n);
    const m = full.nodes.get(n)!;
    m.children.forEach(visit);
    m.satellites.forEach(visit);
  };
  visit(id);
  const faded = new Set<string>();
  for (const e of full.edges) {
    if (system.has(e.from) && !system.has(e.to)) faded.add(e.to);
    if (system.has(e.to) && !system.has(e.from)) faded.add(e.from);
  }
  const keep = (n: string) => system.has(n) || faded.has(n);
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  // The sun first, so it sits at the origin; then the rest in graph order. Nobody outside keeps a parent link
  // into the slice's tree unless the parent came along, and the sun loses its own.
  const nodes: GraphNode[] = [];
  const add = (n: GraphNode) => {
    const copy = { ...n };
    if (n.id === id || (copy.parent && !keep(copy.parent)) || (faded.has(n.id) && copy.parent && !faded.has(copy.parent))) delete copy.parent;
    nodes.push(copy);
  };
  add(byId.get(id)!);
  for (const n of g.nodes) if (n.id !== id && keep(n.id)) add(n);
  const parentOf = new Map(nodes.map((n) => [n.id, n.parent]));
  const edges = g.edges.filter((e) => keep(e.from) && keep(e.to) && (e.type !== "parent-child" || parentOf.get(e.from) === e.to));
  return { graph: { nodes, edges }, faded };
}
