// Lifted edges fade over boxes (aim-fal.88), from full strength at the border to faintest where the text starts.
// Run: node --test test/
import assert from "node:assert/strict";
import { test } from "node:test";
import { FADE_STEPS, fadeAt, overSplit, riseRuns, ShapeGrid, type Shape } from "../src/depth.ts";

// A box from x = 120 to 180, its text from x = 135 to 165 (and y = -4 to 4).
const box = (x: number, y: number): Shape => ({ c: { x, y }, hw: 30, hh: 10, diamond: false, text: [x - 15, y - 4, x + 15, y + 4] });
const grid = new ShapeGrid(
  new Map([
    ["mid", box(150, 0)],
    ["end", box(0, 0)],
  ]),
);
// A straight line in 10 steps from x = 0 to x = 300, at heights 0 to 1 and back.
const pts = Array.from({ length: 11 }, (_, i) => ({ x: i * 30, y: 0 }));
const u = pts.map((_, i) => 4 * (i / 10) * (1 - i / 10));
const mid = (r: { pts: { x: number }[] }, i: number) => (r.pts[i]!.x + r.pts[i + 1]!.x) / 2;

test("fadeAt runs from 1 at the border to 0 where the text starts, by the axis nearer the border", () => {
  const sh = box(150, 0);
  assert.equal(fadeAt({ x: 120, y: 0 }, sh), 1);
  assert.equal(fadeAt({ x: 127.5, y: 0 }, sh), 0.5);
  assert.equal(fadeAt({ x: 135, y: 0 }, sh), 0);
  assert.equal(fadeAt({ x: 150, y: 0 }, sh), 0);
  assert.equal(fadeAt({ x: 150, y: 7 }, sh), 0.5);
  assert.equal(fadeAt({ x: 127.5, y: 7 }, sh), 0.5);
});

test("a line over a box fades from the border to the text and back; full strength outside it", () => {
  const r = overSplit(pts, u, grid, "end", "other")!;
  assert.ok(r);
  assert.equal(r.fade.length, r.pts.length - 1);
  assert.equal(r.u.length, r.pts.length);
  assert.ok(r.pts.some((p) => Math.abs(p.x - 120) < 1e-9));
  assert.ok(r.pts.some((p) => Math.abs(p.x - 180) < 1e-9));
  for (let i = 0; i < r.fade.length; i++) {
    const x = mid(r, i);
    if (x < 120 || x > 180) assert.equal(r.fade[i], FADE_STEPS, `segment at ${x}`);
    else if (x > 135 && x < 165) assert.equal(r.fade[i], 0, `segment at ${x}`);
    else assert.ok(r.fade[i]! < FADE_STEPS, `segment at ${x}`);
  }
  // Fainter step by step on the way in, stronger on the way out.
  const inside = r.fade.map((f, i) => [mid(r, i), f] as const).filter(([x]) => x > 120 && x < 180);
  for (let i = 1; i < inside.length; i++) {
    const [x, f] = inside[i]!, g = inside[i - 1]![1];
    assert.ok(x < 150 ? f <= g : f >= g, `segment at ${x}`);
  }
  assert.ok(new Set(inside.map(([, f]) => f)).size > 4, "a ramp, not a cut");
});

test("the boxes of the ends don't count; a line over no other box isn't cut", () => {
  assert.equal(overSplit(pts, u, grid, "end", "mid"), undefined);
  assert.equal(overSplit([{ x: 0, y: 50 }, { x: 300, y: 50 }], [0, 0], grid, "a", "b"), undefined);
});

test("runs break where the fade changes and keep the line whole", () => {
  const r = overSplit(pts, u, grid, "end", "other")!;
  const runs: { fade: number; from: number; to: number }[] = [];
  riseRuns(r.pts, r.u, (run, _level, fade) => runs.push({ fade, from: run[0]!.x, to: run[run.length - 1]!.x }), r.fade);
  for (let i = 1; i < runs.length; i++) assert.equal(runs[i]!.from, runs[i - 1]!.to);
  const over = runs.filter((x) => x.fade < FADE_STEPS);
  assert.equal(over[0]!.from, 120);
  assert.equal(over[over.length - 1]!.to, 180);
  assert.ok(runs.filter((x) => x.fade === FADE_STEPS).every((x) => x.to <= 120 || x.from >= 180));
});
