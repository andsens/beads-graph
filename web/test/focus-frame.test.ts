// What a view opened on a project frames (aim-fal.79). Run: node --test test/
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import type { Graph, GraphNode } from "../src/types.ts";

// The sources import each other without the .ts, and JSON without the import attribute, that the bundler doesn't
// need; Node does.
registerHooks({
  resolve(spec, ctx, next) {
    try {
      return next(spec, ctx);
    } catch (e) {
      if (spec.startsWith(".") && !/\.\w+$/.test(spec)) return next(`${spec}.ts`, ctx);
      throw e;
    }
  },
  load(url, ctx, next) {
    if (!url.endsWith(".json")) return next(url, ctx);
    return { format: "module", source: `export default ${readFileSync(fileURLToPath(url), "utf8")};`, shortCircuit: true };
  },
});
const { buildModel } = await import("../src/model.ts");
const { Scene } = await import("../src/scene.ts");

const node = (id: string, parent?: string): GraphNode => ({ id, title: id, type: "task", status: "open", priority: 2, ready: true, parent });

// A project whose root was left far to the left of its tree, as aim-g8gij is in the real layout: the root is drawn
// as its base, so where it is stored draws nothing.
function scene(): InstanceType<typeof Scene> {
  const graph: Graph = { nodes: [node("p"), node("p.1", "p"), node("p.2", "p"), node("q")], edges: [] };
  const s = new Scene();
  s.loadStored({
    positions: {
      p: { x: -800, y: 0, pinned: true },
      "p.1": { x: 0, y: 0, pinned: true },
      "p.2": { x: 200, y: 100, pinned: true },
      q: { x: 1000, y: 1000, pinned: true },
    },
  });
  s.setModel(buildModel(graph, "anders"), true);
  return s;
}

test("a project root drawn as its base frames the whole base, not its own stored spot", () => {
  const s = scene();
  s.setBases([{ id: "p", title: "p", outline: [[-40, -30], [240, -30], [240, 130], [-40, 130]], nodes: 2 }]);
  assert.deepEqual(s.focusFrame("p"), { x0: -40, y0: -30, x1: 240, y1: 130 });
});

test("before the bases come, a project root frames the boxes of its tree", () => {
  const f = scene().focusFrame("p")!;
  assert.ok(f.x0 > -100 && f.x1 > 200, `frames the tree, not the stored root at x -800: ${JSON.stringify(f)}`);
});

test("any other node is centred on itself", () => {
  const f = scene().focusFrame("p.1")!;
  assert.equal((f.x0 + f.x1) / 2, 0);
  assert.equal((f.y0 + f.y1) / 2, 0);
});
