// The show-while-open rule of the dev controls box (aim-fal.78). Run: node --test test/
import assert from "node:assert/strict";
import { test } from "node:test";
import { shows, valueOf, valuesText, type SliderControl, type ToggleControl } from "../src/dev-controls.ts";

const slider: SliderControl = { kind: "slider", id: "arch.eye", job: "aim-fal.76", label: "eye", min: 100, max: 2000, step: 10, default: 450, set: () => {} };
const toggle: ToggleControl = { kind: "toggle", id: "x.on", job: "aim-fal.76", label: "on", default: false, set: () => {} };

test("a control shows in dev mode while its job is not closed", () => {
  const st = new Map([["aim-fal.76", "open"], ["aim-1", "in_progress"], ["aim-2", "blocked"], ["aim-3", "deferred"], ["aim-4", "closed"]]);
  assert.equal(shows("aim-fal.76", true, st), true);
  assert.equal(shows("aim-1", true, st), true);
  assert.equal(shows("aim-2", true, st), true);
  assert.equal(shows("aim-3", true, st), true);
  assert.equal(shows("aim-4", true, st), false, "closed job: gone");
  assert.equal(shows("aim-9", true, st), false, "a job not in the graph: gone");
  assert.equal(shows("aim-fal.76", false, st), false, "not in dev mode");
  assert.equal(shows("aim-fal.76", true, undefined), false, "before the graph is in");
});

test("the stored value applies only while the control shows; then the code's default", () => {
  assert.equal(valueOf(slider, true, 200), 200);
  assert.equal(valueOf(slider, false, 200), 450, "closed job: the default, whatever is stored");
  assert.equal(valueOf(slider, true, undefined), 450);
  assert.equal(valueOf(slider, true, "x"), 450, "a stored value of the wrong kind");
  assert.equal(valueOf(slider, true, 5), 100, "clamped to the range");
  assert.equal(valueOf(toggle, true, true), true);
  assert.equal(valueOf(toggle, false, true), false);
  assert.equal(valueOf(toggle, true, 1), false);
});

test("the copied values name job, control and value", () => {
  assert.equal(
    valuesText([
      { id: "arch.eye", job: "aim-fal.76", value: 300, default: 450 },
      { id: "arch.drop", job: "aim-fal.76", value: 0, default: 0 },
    ]),
    "aim-fal.76 arch.eye = 300\naim-fal.76 arch.drop = 0 (default)",
  );
});
