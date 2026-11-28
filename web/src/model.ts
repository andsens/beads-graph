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
  /** Dependency depth from the root: at least one ring past the parent, one past every blocker in its system. */
  ring: number;
  /** Closed, and so is everything below it. */
  doneSubtree: boolean;
  visual: Visual;
  waitsOnMe: boolean;
  openDecision: boolean;
  /** Outside the system the view is about (scope=idea): context, drawn faded. Set by applyView. */
  faded: boolean;
  /** Not in the current scope: laid out like the rest, not drawn. Set by applyView. */
  hidden: boolean;
}

export interface Model {
  nodes: Map<string, ModelNode>;
  /** Roots in graph order: issues without a parent in this graph, satellites excepted. Each is its own sun. */
  roots: string[];
  /** The outermost ring in each root's system. */
  maxRing: Map<string, number>;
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
  g.nodes.forEach((node, order) => {
    if (nodes.has(node.id)) return;
    nodes.set(node.id, {
      node,
      order,
      children: [],
      satellites: [],
      root: node.id,
      ring: 0,
      doneSubtree: false,
      visual: visualOf(node),
      waitsOnMe: node.assignee === me && node.status !== "closed",
      openDecision: (node.labels ?? []).includes("open-decision"),
      faded: false,
      hidden: false,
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

  computeRings(nodes, edges);

  const done = (id: string): boolean => {
    const m = nodes.get(id)!;
    const childrenDone = m.children.map(done).every(Boolean);
    m.doneSubtree = m.node.status === "closed" && childrenDone;
    return m.doneSubtree;
  };
  for (const r of roots) done(r);

  const maxRing = new Map<string, number>();
  for (const m of nodes.values()) maxRing.set(m.root, Math.max(maxRing.get(m.root) ?? 0, m.ring));

  return { nodes, roots, maxRing, edges };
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

function computeRings(nodes: Map<string, ModelNode>, edges: GraphEdge[]): void {
  const blockers = new Map<string, string[]>();
  for (const e of edges) {
    if (e.type !== "blocks") continue;
    const list = blockers.get(e.from) ?? [];
    list.push(e.to);
    blockers.set(e.from, list);
  }
  const memo = new Map<string, number>();
  const visiting = new Set<string>();
  const ring = (id: string): number => {
    const known = memo.get(id);
    if (known !== undefined) return known;
    const m = nodes.get(id)!;
    if (!m.parent) {
      memo.set(id, 0);
      return 0;
    }
    if (visiting.has(id)) return 0; // a blocks cycle: depth stops here
    visiting.add(id);
    let r = ring(m.parent) + 1;
    for (const b of blockers.get(id) ?? []) {
      const bm = nodes.get(b);
      // Only blockers drawn on the rings of the same system define depth; satellites and other suns don't.
      if (!bm || bm.satelliteOf || bm.root !== m.root || isAncestor(nodes, b, id) || isAncestor(nodes, id, b)) continue;
      r = Math.max(r, ring(b) + 1);
    }
    visiting.delete(id);
    memo.set(id, r);
    return r;
  };
  for (const m of nodes.values()) if (!m.satelliteOf) m.ring = ring(m.node.id);
  for (const m of nodes.values()) if (m.satelliteOf) m.ring = nodes.get(m.satelliteOf)!.ring;
}

function isAncestor(nodes: Map<string, ModelNode>, maybeAncestor: string, id: string): boolean {
  let cur = nodes.get(id)?.parent;
  while (cur) {
    if (cur === maybeAncestor) return true;
    cur = nodes.get(cur)?.parent;
  }
  return false;
}
