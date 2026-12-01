// The zoom pips swell by their distance to the pointer (aim-fal.89). Run: node --test test/
import assert from "node:assert/strict";
import { test } from "node:test";
import { swell } from "../src/pip-swell.ts";

test("the pip under the pointer swells the most, and less with distance on either side", () => {
  assert.equal(swell(0), 1);
  const ds = [0, 4, 8, 12, 16, 20];
  for (let i = 1; i < ds.length; i++) assert.ok(swell(ds[i]) < swell(ds[i - 1]), `swell(${ds[i]})`);
  assert.equal(swell(-8), swell(8));
});

test("beyond the reach a pip stays at rest", () => {
  assert.equal(swell(20), 0);
  assert.equal(swell(60), 0);
  assert.equal(swell(-25), 0);
});
