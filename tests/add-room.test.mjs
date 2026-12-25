import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { parseRoomUrl } from "../public/add-room.js";
import { newKey } from "../public/crypto.js";
import { qrcode } from "../public/qrcode.js";

const origin = "https://talkrr.example";
const id = "A".repeat(22), key = newKey(), url = `${origin}/r/${id}#${key}`;

test("ルーム追加: このアプリの招待URLだけを受け付ける", () => {
  assert.deepEqual(parseRoomUrl(`  ${url}\n`, origin), { id, url: `/r/${id}#${key}` });
  assert.deepEqual(parseRoomUrl(`/r/${id}#${key}`, origin), { id, url: `/r/${id}#${key}` });
  for (const value of ["", "not a url", `${origin}/`, `${origin}/r/${id}`, `${origin}/r/${id}#bad`,
    `https://evil.example/r/${id}#${key}`, `${origin}/r/${id}/extra#${key}`]) {
    assert.equal(parseRoomUrl(value, origin), null);
  }
});

test("ルーム追加: 管理画面のQRコードを画像データから読み取れる", () => {
  const sandbox = {};
  sandbox.self = sandbox;
  runInNewContext(readFileSync(new URL("../public/jsqr.js", import.meta.url), "utf8"), sandbox);
  const qr = qrcode(0, "M");
  qr.addData(url);
  qr.make();
  const scale = 4, margin = 4, modules = qr.getModuleCount(), size = (modules + margin * 2) * scale;
  const pixels = new Uint8ClampedArray(size * size * 4).fill(255);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const row = Math.floor(y / scale) - margin, col = Math.floor(x / scale) - margin;
    const dark = row >= 0 && col >= 0 && row < modules && col < modules && qr.isDark(row, col);
    const i = (y * size + x) * 4;
    pixels[i] = pixels[i + 1] = pixels[i + 2] = dark ? 0 : 255;
  }
  const decoded = sandbox.jsQR(pixels, size, size);
  assert.equal(decoded?.data, url);
  assert.equal(parseRoomUrl(decoded?.data ?? "", origin)?.id, id);
});
