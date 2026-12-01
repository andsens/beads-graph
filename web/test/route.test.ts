// Routed edges as splines (aim-fal.82.1). Run: node --test test/
import assert from "node:assert/strict";
import { test } from "node:test";
import { bends, cutAtHead, headBase, mixPoint, reversed, spline, subSteps } from "../src/route.ts";

const pts = [
  { x: 0, y: 0 },
  { x: 100, y: 0 },
  { x: 100, y: 80 },
  { x: 220, y: 90 },
];
const near = (p: { x: number; y: number }, q: { x: number; y: number }, eps = 1e-9) => Math.hypot(p.x - q.x, p.y - q.y) < eps;

test("the curve runs through every point, its samples as many as the bends say", () => {
  const b = bends(pts);
  const line = spline(pts, b);
  assert.equal(line.length, b.counts.reduce((a, c) => a + c, 0) + 1);
  let at = 0;
  for (let i = 0; i < pts.length; i++) {
    assert.ok(near(line[at]!, pts[i]!), `point ${i}`);
    at += b.counts[i] ?? 0;
  }
});

test("on screen each sample step is cut into `sub`, the index points kept", () => {
  const b = bends(pts);
  const coarse = spline(pts, b), fine = spline(pts, b, 3);
  assert.equal(fine.length, (coarse.length - 1) * 3 + 1);
  for (let i = 0; i < coarse.length; i++) assert.ok(near(fine[i * 3]!, coarse[i]!, 1e-6));
  assert.equal(subSteps(1), 1);
  assert.ok(subSteps(8) > 1);
});

test("the curve leaves and ends along its first and last legs", () => {
  // Sampled finely, the first and last chords lie along the tangents.
  const line = spline(pts, bends(pts), 200);
  const n = line.length;
  const sin = (d: { x: number; y: number }, leg: { x: number; y: number }) => Math.abs(d.x * leg.y - d.y * leg.x) / Math.hypot(d.x, d.y) / Math.hypot(leg.x, leg.y);
  assert.ok(sin({ x: line[1]!.x - line[0]!.x, y: line[1]!.y - line[0]!.y }, { x: 100, y: 0 }) < 0.01);
  assert.ok(sin({ x: line[n - 1]!.x - line[n - 2]!.x, y: line[n - 1]!.y - line[n - 2]!.y }, { x: 120, y: 10 }) < 0.01);
});

test("drawn the other way, the curve is the same", () => {
  const b = bends(pts);
  const fwd = spline(pts, b), back = spline([...pts].reverse(), reversed(b)).reverse();
  assert.equal(fwd.length, back.length);
  for (let i = 0; i < fwd.length; i++) assert.ok(near(fwd[i]!, back[i]!, 1e-6));
});

test("a leg whose curve runs into something swings out less, down to straight", () => {
  const b = bends(pts, (_curve, i) => i !== 1);
  assert.deepEqual(b.scales, [1, 0, 1]);
  // Straight: every sample of leg 1 on the segment from (100, 0) to (100, 80).
  const line = spline(pts, b);
  for (let k = b.counts[0]!; k <= b.counts[0]! + b.counts[1]!; k++) assert.ok(Math.abs(line[k]!.x - 100) < 1e-9);
  // A node beside leg 1, reached by the full swing but not by half of it.
  const swing = (curve: { x: number }[]) => Math.max(...curve.map((p) => Math.abs(p.x - 100)));
  let full = 0;
  bends(pts, (curve, i) => (i === 1 && (full = swing(curve)), true));
  assert.ok(full > 1);
  const half = bends(pts, (curve, i) => i !== 1 || swing(curve) < full * 0.75);
  assert.equal(half.scales[1], 0.5);
});

test("a line of two points stays straight", () => {
  assert.deepEqual(spline([{ x: 0, y: 0 }, { x: 5, y: 5 }]), [{ x: 0, y: 0 }, { x: 5, y: 5 }]);
});

test("an arrow head's base lies one head length back on the curve, and the line stops there (aim-fal.88)", () => {
  const line = spline(pts, bends(pts));
  const end = line[line.length - 1]!;
  const h = headBase(line, 12)!;
  assert.ok(Math.abs(Math.hypot(end.x - h.at.x, end.y - h.at.y) - 12) < 1e-9);
  // The head points from its base to the tip.
  assert.ok(Math.abs(Math.hypot(...h.u) - 1) < 1e-9);
  assert.ok(near({ x: h.at.x + h.u[0] * 12, y: h.at.y + h.u[1] * 12 }, end));
  const cut = cutAtHead(line, h, mixPoint);
  assert.equal(cut.length, line.length);
  assert.ok(near(cut[cut.length - 1]!, h.at));
  for (let j = 0; j <= h.i; j++) assert.deepEqual(cut[j], line[j]);
  // Nothing of the line is nearer the tip than the base.
  for (const p of cut) assert.ok(Math.hypot(end.x - p.x, end.y - p.y) >= 12 - 1e-9);
  assert.equal(headBase([{ x: 0, y: 0 }, { x: 5, y: 0 }], 12), undefined);
});
