// The title hint and status names of rename and state by hand (aim-fal.75). Run: node --test test/
import assert from "node:assert/strict";
import { test } from "node:test";
import { statusLabel, TITLE_LIMIT, titleHint, titleLength } from "../src/edit-text.ts";

test("the title counts against the filing rule's 40 and only hints past it", () => {
  assert.equal(TITLE_LIMIT, 40);
  assert.equal(titleLength("  Upload retries  "), 14);
  assert.equal(titleLength("Ünïcødé ✎"), 9);
  assert.deepEqual(titleHint("Upload retries"), { text: "14 / 40", over: false });
  assert.deepEqual(titleHint("x".repeat(40)), { text: "40 / 40", over: false });
  const over = titleHint("x".repeat(41));
  assert.equal(over.over, true);
  assert.match(over.text, /^41 \/ 40: titles read best/);
});

test("status names read as words", () => {
  assert.equal(statusLabel("in_progress"), "in progress");
  assert.equal(statusLabel("deferred"), "deferred");
  assert.equal(statusLabel("needs_review"), "needs review");
});
