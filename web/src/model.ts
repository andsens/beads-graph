// What the layout and the renderer need to know about the graph, derived once per fetch.
import type { Graph, GraphEdge, GraphNode } from "./types";

export type Visual = "done" | "active" | "ready" | "waiting" | "deferred";

export interface ModelNode {
  node: GraphNode;
  /** Position in the graph JSON: the sibling order (the contract has no creation time). */
  order: number;
  parent?: string;
  children: string[];
  /** Decisions hanging off this node. */
  satellites: string[];
  /** Set when this node is a decision drawn as a satellite of that node. */
  satelliteOf?: string;
  /** The root (sun) of the system this node belongs to. */
  root: string;
  /** Drawn as the top of a tree (a wider box, bold title): no parent of its own, and some node names it as its parent.
   *  By the node's own fields, as the core decides it (src/placement.rs, Shape::size), so both see the same box. */
  sun: boolean;
  /** Some node names this one as its parent, by the node's own fields as the core counts it. A decision without
   *  children is a small diamond, whether or not it hangs off a node (src/placement.rs, Shape::size). */
  named: boolean;
  visual: Visual;
  waitsOnMe: boolean;
  openDecision: boolean;
  /** Outside the system the view is about (scope=idea): context, drawn faded. Set by applyView. */
  faded: boolean;
  /** Outside the current scope: drawn very dim, still clickable (aim-fal.28). Set by applyView. */
  dim: boolean;
  /** On a collapsed idea that isn't open (aim-fal.55): not drawn; the root it is folded into stands for it. Set by
   *  Scene.applyFolds. */
  foldedInto?: string;
  /** The root of a collapsed idea that isn't open (aim-fal.55): drawn as one node of this full size in layout units,
   *  its icon on the left and its title beside it. Set by Scene.applyFolds. */
  collapsed?: { w: number; h: number };
}

export interface Model {
  nodes: Map<string, ModelNode>;
  /** Roots in graph order: issues without a parent in this graph, satellites excepted. Each is its own sun. */
  roots: string[];
  edges: GraphEdge[];
}

export function visualOf(n: GraphNode): Visual {
  if (n.status === "closed") return "done";
  if (n.status === "deferred") return "deferred";
  if (n.status === "in_progress") return "active";
  if (n.ready) return "ready";
  return "waiting";
}

export function buildModel(g: Graph, me: string): Model {
  const nodes = new Map<string, ModelNode>();
  const named = new Set(g.nodes.map((n) => n.parent).filter((p): p is string => !!p));
  g.nodes.forEach((node, order) => {
    if (nodes.has(node.id)) return;
    nodes.set(node.id, {
      node,
      order,
      children: [],
      satellites: [],
      root: node.id,
      sun: !node.parent && named.has(node.id),
      named: named.has(node.id),
      visual: visualOf(node),
      waitsOnMe: me !== "" && node.assignee === me && node.status !== "closed",
      openDecision: (node.labels ?? []).includes("open-decision"),
      faded: false,
      dim: false,
    });
  });

  const edges = g.edges.filter((e) => nodes.has(e.from) && nodes.has(e.to));

  // Parents: the node's own field, else a parent-child edge.
  for (const m of nodes.values()) {
    if (m.node.parent && nodes.has(m.node.parent) && m.node.parent !== m.node.id) m.parent = m.node.parent;
  }
  for (const e of edges) {
    if (e.type !== "parent-child") continue;
    const child = nodes.get(e.from);
    if (child && !child.parent && e.to !== e.from) child.parent = e.to;
  }
  breakParentCycles(nodes);

  const hasChildren = new Set<string>();
  for (const m of nodes.values()) if (m.parent) hasChildren.add(m.parent);

  // Decisions hang as satellites off the node they govern: their parent, else the node they are related to,
  // else the node they block. A decision with children of its own stays a node.
  for (const m of nodes.values()) {
    if (m.node.type !== "decision" || hasChildren.has(m.node.id)) continue;
    let gov = m.parent;
    if (!gov) gov = edges.find((e) => isRelatedLike(e.type) && e.from === m.node.id && nodes.get(e.to)?.node.type !== "decision")?.to;
    if (!gov) gov = edges.find((e) => isRelatedLike(e.type) && e.to === m.node.id && nodes.get(e.from)?.node.type !== "decision")?.from;
    if (!gov) gov = edges.find((e) => e.type === "blocks" && e.to === m.node.id && nodes.get(e.from)?.node.type !== "decision")?.from;
    if (gov) m.satelliteOf = gov;
  }
  // A satellite of a satellite would float free; attach it to the end of the chain.
  for (const m of nodes.values()) {
    const seen = new Set<string>([m.node.id]);
    while (m.satelliteOf && nodes.get(m.satelliteOf)?.satelliteOf && !seen.has(m.satelliteOf)) {
      seen.add(m.satelliteOf);
      m.satelliteOf = nodes.get(m.satelliteOf)!.satelliteOf;
    }
    if (m.satelliteOf && seen.has(m.satelliteOf)) m.satelliteOf = undefined;
  }

  const sorted = [...nodes.values()].sort((a, b) => a.order - b.order);
  for (const m of sorted) {
    if (m.satelliteOf) nodes.get(m.satelliteOf)!.satellites.push(m.node.id);
    else if (m.parent) nodes.get(m.parent)!.children.push(m.node.id);
  }
  // A satellite's own parent link is dropped from the tree: it orbits instead.
  const roots = sorted.filter((m) => !m.satelliteOf && !m.parent).map((m) => m.node.id);

  // Roots, top-down.
  const setRoot = (id: string, root: string) => {
    const m = nodes.get(id)!;
    m.root = root;
    for (const c of m.children) setRoot(c, root);
    for (const s of m.satellites) nodes.get(s)!.root = root;
  };
  for (const r of roots) setRoot(r, r);

  return { nodes, roots, edges };
}

function isRelatedLike(t: string): boolean {
  return t !== "blocks" && t !== "parent-child";
}

function breakParentCycles(nodes: Map<string, ModelNode>): void {
  for (const m of nodes.values()) {
    const seen = new Set<string>();
    let cur: ModelNode | undefined = m;
    while (cur?.parent) {
      if (seen.has(cur.node.id)) {
        cur.parent = undefined;
        break;
      }
      seen.add(cur.node.id);
      cur = nodes.get(cur.parent);
    }
  }
}
