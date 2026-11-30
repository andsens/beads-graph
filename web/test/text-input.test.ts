// The key rule of the one text input (aim-fal.74). Run: node --test test/ (Node 24 strips the types).
import assert from "node:assert/strict";
import { test } from "node:test";
import { type KeyPress, keyAction, placeholderWithKey, submitKey } from "../src/text-input.ts";

const key = (k: string, mods: Partial<KeyPress> = {}): KeyPress => ({ key: k, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods });

test("a multi-line box submits on Ctrl+Enter and Cmd+Enter", () => {
  assert.equal(keyAction(key("Enter", { ctrlKey: true }), true, false), "submit");
  assert.equal(keyAction(key("Enter", { metaKey: true }), true, false), "submit");
});

test("in a multi-line box plain and Shift+Enter make a new line", () => {
  assert.equal(keyAction(key("Enter"), true, false), null);
  assert.equal(keyAction(key("Enter", { shiftKey: true }), true, false), null);
  assert.equal(keyAction(key("Enter", { ctrlKey: true, shiftKey: true }), true, false), null);
  assert.equal(keyAction(key("Enter", { ctrlKey: true, altKey: true }), true, false), null);
});

test("a single-line field submits on plain Enter only", () => {
  assert.equal(keyAction(key("Enter"), false, false), "submit");
  assert.equal(keyAction(key("Enter", { ctrlKey: true }), false, false), null);
  assert.equal(keyAction(key("Enter", { shiftKey: true }), false, false), null);
  assert.equal(keyAction(key("Enter", { altKey: true }), false, false), null);
});

test("Esc cancels only where there is a cancel", () => {
  assert.equal(keyAction(key("Escape"), true, true), "cancel");
  assert.equal(keyAction(key("Escape"), false, true), "cancel");
  assert.equal(keyAction(key("Escape"), true, false), null);
  assert.equal(keyAction(key("Escape", { shiftKey: true }), true, true), null);
});

test("an Enter that confirms an IME composition never submits", () => {
  assert.equal(keyAction(key("Enter", { ctrlKey: true, isComposing: true }), true, false), null);
  assert.equal(keyAction(key("Enter", { isComposing: true }), false, false), null);
  assert.equal(keyAction(key("Escape", { isComposing: true }), true, true), null);
});

test("other keys do nothing", () => {
  for (const k of ["a", "Tab", "ArrowUp", " "]) {
    assert.equal(keyAction(key(k, { ctrlKey: true }), true, true), null);
    assert.equal(keyAction(key(k), false, true), null);
  }
});

test("the key hint is written the same way everywhere", () => {
  assert.equal(submitKey(true, false), "Ctrl+Enter");
  assert.equal(submitKey(true, true), "⌘+Enter");
  assert.equal(submitKey(false, true), "Enter");
  assert.equal(placeholderWithKey("Message to this session", true, false, false), "Message to this session (Ctrl+Enter)");
  assert.equal(placeholderWithKey("New icon", false, false, false), "New icon (Enter)");
  assert.equal(placeholderWithKey("What should change here?", true, true, false), "What should change here? (Ctrl+Enter, Esc cancels)");
});
