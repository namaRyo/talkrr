import { test } from "node:test";
import assert from "node:assert/strict";
import { protectPin } from "../public/pin.js";

test("PINは初期表示・ページ離脱・復元のたびに消す", () => {
  const listeners = new Map();
  const target = { addEventListener: (name, listener) => listeners.set(name, listener) };
  const classes = new Set();
  const input = { value: "1234", classList: { add: (name) => classes.add(name) } };

  protectPin(input, target);
  assert.equal(input.value, "");
  assert.ok(classes.has("ready"));

  input.value = "5678";
  listeners.get("pagehide")();
  assert.equal(input.value, "");

  input.value = "9012";
  listeners.get("pageshow")();
  assert.equal(input.value, "");
});
