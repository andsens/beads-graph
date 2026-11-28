// Scopes (contract section 3) over one global layout (aim-y1f0): every scope lays out the whole graph the same
// way and only picks which nodes show. scope=idea: the issue, its descendants and their decisions, plus every
// node that shares an edge with them, drawn faded. scope=repo: the nodes the core returns for that repository.
import type { Model } from "./model";

export function ideaView(model: Model, id: string): { visible: Set<string>; faded: Set<string> } {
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
  return { visible: new Set([...system, ...faded]), faded };
}

/** Marks what the scope hides and fades; without `visible` everything shows. */
export function applyView(model: Model, visible?: ReadonlySet<string>, faded?: ReadonlySet<string>): void {
  for (const [id, m] of model.nodes) {
    m.hidden = visible ? !visible.has(id) : false;
    m.faded = faded?.has(id) ?? false;
  }
}
