// Zoomed-out label order and the deferred rule (aim-fal.25). Run: node --test test/
import assert from "node:assert/strict";
import { test } from "node:test";
import { activeRank } from "../src/active-labels.ts";

test("waiting beats running beats an open decision", () => {
  const waiting = activeRank(false, "in_progress", ["running", "waiting"]);
  const running = activeRank(false, "in_progress", ["running"]);
  const decision = activeRank(true, "open", []);
  assert.ok(waiting !== undefined && running !== undefined && decision !== undefined);
  assert.ok(waiting < running && running < decision);
  assert.equal(activeRank(true, "open", ["waiting"]), waiting, "a session outranks the decision label");
});

test("a deferred or closed decision gets no label; an idle session does not count", () => {
  assert.equal(activeRank(true, "deferred", []), undefined);
  assert.equal(activeRank(true, "closed", []), undefined);
  assert.equal(activeRank(false, "open", ["idle"]), undefined);
  assert.equal(activeRank(false, "open", []), undefined);
});
