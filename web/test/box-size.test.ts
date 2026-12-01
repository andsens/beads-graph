// Boxes keep their true size at every zoom; only the content simplifies (aim-fal.25). Run: node --test test/
import assert from "node:assert/strict";
import { test } from "node:test";
import { boxAt, boxPlain, boxTextShows } from "../src/boxes.ts";
import type { ModelNode } from "../src/model.ts";

const node = (type: string, title: string, visual = "ready") =>
  ({ node: { id: "x", type, title }, visual, sun: false, children: [] }) as unknown as ModelNode;

test("a box has its true size at every zoom", () => {
  for (const m of [node("task", "Upload retries"), node("epic", "A longer title that wraps onto two lines here"), node("feature", "Done thing", "done")]) {
    const full = boxAt(m, 1);
    for (const k of [0.8, 0.6, 0.4, 0.25, 0.1, 0.03]) {
      const b = boxAt(m, k);
      assert.ok(Math.abs(b.hw - full.hw * k) < 1e-9 && Math.abs(b.hh - full.hh * k) < 1e-9, `${m.node.title} at ${k}`);
    }
  }
});

test("content goes in steps: title, then the title at true scale, then plain", () => {
  const m = node("task", "Upload retries");
  const near = boxAt(m, 1);
  assert.ok(near.lines && !near.small && boxTextShows(1) && !boxPlain(1));
  // Past readable size the title stays at true scale (Anders, 2026-12-01), marked small so labels treat the box as empty.
  for (const k of [0.6, 0.5344, 0.4, 0.35]) {
    const b = boxAt(m, k);
    assert.ok(b.lines && b.small && !boxTextShows(k) && !boxPlain(k), `at ${k}`);
    assert.ok(Math.abs(b.fontPx! - near.fontPx! * k) < 1e-9 && Math.abs(b.maxW! - near.maxW! * k) < 1e-9, `true scale at ${k}`);
    assert.deepEqual(b.lines, near.lines);
  }
  const plain = boxAt(m, 0.3);
  assert.ok(boxPlain(0.3) && !plain.lines && !plain.small);
});
