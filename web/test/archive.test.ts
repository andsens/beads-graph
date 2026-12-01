import { test } from "node:test";
import assert from "node:assert/strict";
import { subtreeGraph, topArchived } from "../src/archive.ts";
import type { Graph, GraphNode } from "../src/types.ts";

const node = (id: string, parent?: string): GraphNode => ({ id, title: id, type: "task", status: "closed", priority: 2, ready: false, parent });

const archive: Graph = {
  nodes: [node("epic"), node("a", "epic"), node("a.1", "a"), node("lone", "live-parent")],
  edges: [
    { from: "a", to: "epic", type: "parent-child" },
    { from: "a.1", to: "a", type: "parent-child" },
    { from: "lone", to: "a.1", type: "related" },
  ],
};

test("the top of an archived tree is its highest archived ancestor", () => {
  assert.equal(topArchived(archive, "a.1"), "epic");
  assert.equal(topArchived(archive, "epic"), "epic");
  // its parent is live: it is the top of its own archived tree
  assert.equal(topArchived(archive, "lone"), "lone");
});

test("the clean view holds the tree and only the edges inside it", () => {
  const g = subtreeGraph(archive, "epic");
  assert.deepEqual(g.nodes.map((n) => n.id), ["epic", "a", "a.1"]);
  assert.equal(g.edges.length, 2);
  assert.deepEqual(subtreeGraph(archive, "gone"), { nodes: [], edges: [] });
});
