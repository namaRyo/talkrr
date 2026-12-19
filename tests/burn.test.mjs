import { test } from "node:test";
import assert from "node:assert/strict";

const values = new Map();
globalThis.localStorage = {
  getItem: (key) => values.get(key) ?? null,
  setItem: (key, value) => values.set(key, value),
  removeItem: (key) => values.delete(key),
};
const { clearBurnPin, hasBurnPin, isBurnPin, setBurnPin } = await import("../public/burn.js");

test("緊急削除 PIN はブラウザだけにハッシュで保存し、設定した値だけに反応する", async () => {
  assert.equal(hasBurnPin(), false);
  assert.equal(await isBurnPin("9999"), false);
  await assert.rejects(setBurnPin("0000"));
  await assert.rejects(setBurnPin("123"));
  await setBurnPin("9999");
  assert.equal(hasBurnPin(), true);
  assert.equal(await isBurnPin("9999"), true);
  assert.equal(await isBurnPin("9998"), false);
  assert.equal(await isBurnPin("0000"), false);
  assert.ok(![...values.values()].some((value) => value.includes("9999")));
  clearBurnPin();
  assert.equal(hasBurnPin(), false);
});
