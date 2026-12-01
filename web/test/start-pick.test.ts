// The model and effort a start sends (aim-fal.87). Run: node --test test/
import assert from "node:assert/strict";
import { test } from "node:test";
import { startPick } from "../src/start-pick.ts";

const catalog = {
  models: [
    { id: "claude/claude-opus-5-5", label: "Opus 5.5", efforts: [{ id: "low", label: "Low" }, { id: "high", label: "High" }], defaultEffort: "low" },
    { id: "claude/claude-opus-5", label: "Opus 5", efforts: [{ id: "off", label: "Off" }, { id: "high", label: "High" }] },
  ],
  defaultModel: "claude/claude-opus-5-5",
};

test("without a suggestion or a pick a start sends nothing: the host's defaults", () => {
  assert.deepEqual(startPick(undefined, undefined, catalog), {});
  assert.deepEqual(startPick(undefined, undefined, null), {});
});

test("the suggestion is what a start sends until the panel changes it", () => {
  const suggest = { model: "claude/claude-opus-5", effort: "off" };
  assert.deepEqual(startPick(suggest, undefined, catalog), suggest);
  assert.deepEqual(startPick(suggest, undefined, null), suggest, "without the host's models, as suggested");
  assert.deepEqual(startPick(suggest, { effort: "high" }, catalog), { model: "claude/claude-opus-5", effort: "high" });
  assert.deepEqual(startPick(suggest, { model: "claude/claude-opus-5-5" }, catalog), { model: "claude/claude-opus-5-5" }, "off isn't an effort of Opus 5.5");
  assert.deepEqual(startPick(suggest, { model: "claude/claude-opus-5-5", effort: "high" }, catalog), { model: "claude/claude-opus-5-5", effort: "high" });
});

test("an effort alone applies to the host's default model when that model takes it", () => {
  assert.deepEqual(startPick({ effort: "high" }, undefined, catalog), { effort: "high" });
  assert.deepEqual(startPick({ effort: "off" }, undefined, catalog), {});
  assert.deepEqual(startPick({ effort: "max" }, undefined, { models: [] }), { effort: "max" }, "a model the catalog doesn't know keeps it");
});
