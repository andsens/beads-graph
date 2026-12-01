// Lifted edges fade over boxes (aim-fal.88). Run: node --test test/
import assert from "node:assert/strict";
import { test } from "node:test";
import { overSplit, riseRuns, ShapeGrid, type Shape } from "../src/depth.ts";

const box = (x: number, y: number): Shape => ({ c: { x, y }, hw: 30, hh: 10, diamond: false });
const grid = new ShapeGrid(
  new Map([
    ["mid", box(150, 0)],
    ["end", box(0, 0)],
  ]),
);
// A straight line in 10 steps from x = 0 to x = 300, at heights 0 to 1 and back.
const pts = Array.from({ length: 11 }, (_, i) => ({ x: i * 30, y: 0 }));
const u = pts.map((_, i) => 4 * (i / 10) * (1 - i / 10));

test("a line over a box is cut at its borders; only the stretch inside is over", () => {
  const r = overSplit(pts, u, grid, "end", "other")!;
  assert.ok(r);
  assert.equal(r.over.length, r.pts.length - 1);
  assert.equal(r.u.length, r.pts.length);
  for (let i = 0; i < r.over.length; i++) {
    const mx = (r.pts[i]!.x + r.pts[i + 1]!.x) / 2;
    assert.equal(r.over[i], mx > 120 && mx < 180, `segment at ${mx}`);
  }
  assert.ok(r.pts.some((p) => Math.abs(p.x - 120) < 1e-9));
  assert.ok(r.pts.some((p) => Math.abs(p.x - 180) < 1e-9));
});

test("the boxes of the ends don't count; a line over no other box isn't cut", () => {
  assert.equal(overSplit(pts, u, grid, "end", "mid"), undefined);
  assert.equal(overSplit([{ x: 0, y: 50 }, { x: 300, y: 50 }], [0, 0], grid, "a", "b"), undefined);
});

test("runs break where a line goes over a box and keep the line whole", () => {
  const r = overSplit(pts, u, grid, "end", "other")!;
  const runs: { over: boolean; from: number; to: number }[] = [];
  riseRuns(r.pts, r.u, (run, _level, over) => runs.push({ over, from: run[0]!.x, to: run[run.length - 1]!.x }), r.over);
  for (let i = 1; i < runs.length; i++) assert.equal(runs[i]!.from, runs[i - 1]!.to);
  const over = runs.filter((x) => x.over);
  assert.equal(over[0]!.from, 120);
  assert.equal(over[over.length - 1]!.to, 180);
  assert.ok(runs.filter((x) => !x.over).every((x) => x.to <= 120 || x.from >= 180));
});
