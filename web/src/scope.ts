// Scopes (contract section 3) over one global layout (aim-y1f0). A scope picks what is highlighted and where the
// camera looks, never what is drawn (aim-fal.28): every node shows, those outside the scope very dim.
// scope=idea: the issue, its descendants and their decisions in full, plus every node that shares an edge with them,
// faded. scope=repo: the nodes the core returns for that repository.
import type { Model } from "./model";

export function ideaView(model: Model, id: string): { inScope: Set<string>; faded: Set<string> } {
  if (!model.nodes.has(id)) throw new Error(`No issue ${id} in the graph.`);
  const system = new Set<string>();
  const visit = (n: string) => {
    system.add(n);
    const m = model.nodes.get(n)!;
    m.children.forEach(visit);
    m.satellites.forEach(visit);
  };
  visit(id);
  const faded = new Set<string>();
  for (const e of model.edges) {
    if (system.has(e.from) && !system.has(e.to)) faded.add(e.to);
    if (system.has(e.to) && !system.has(e.from)) faded.add(e.from);
  }
  return { inScope: new Set([...system, ...faded]), faded };
}

/** Marks what lies outside the scope (dim) and what is context (faded); without `inScope` everything is in scope. */
export function applyView(model: Model, inScope?: ReadonlySet<string>, faded?: ReadonlySet<string>): void {
  for (const [id, m] of model.nodes) {
    m.dim = inScope ? !inScope.has(id) : false;
    m.faded = faded?.has(id) ?? false;
  }
}
