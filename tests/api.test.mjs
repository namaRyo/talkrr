import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { linkify } from "../public/linkify.js";

const PORT = 8799, B = `http://127.0.0.1:${PORT}`, PASSWORD = "test-password";
const dir = mkdtempSync(joinPath(tmpdir(), "talkrr-"));
let server, cookie;

before(async () => {
  server = spawn(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "dev", "--port", PORT, "--ip", "127.0.0.1",
    "--persist-to", dir, "--var", `ADMIN_PASSWORD:${PASSWORD}`], { stdio: "pipe" });
  let out = "";
  server.stdout.on("data", (d) => (out += d)); server.stderr.on("data", (d) => (out += d));
  for (let i = 0; ; i++) {
    if (server.exitCode !== null || i > 120) throw new Error(`起動できない\n${out}`);
    if (await fetch(`${B}/icon.svg`).then((r) => r.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  const r = await post("/api/admin/login", { password: PASSWORD });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("set-cookie"), /HttpOnly; SameSite=Strict/);
  cookie = r.headers.get("set-cookie").split(";")[0];
});
after(async () => {
  if (server.exitCode === null) { server.kill("SIGINT"); await new Promise((r) => server.once("exit", r)); }
  rmSync(dir, { recursive: true, force: true });
});

const post = (path, body, headers = {}, method = "POST") =>
  fetch(B + path, { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...headers } });
const admin = (path, body, method) => post(`/api/admin/${path}`, body, { Cookie: cookie }, method);
const newRoom = async (pin = "1234") => (await (await admin("rooms", { name: "部屋", pin })).json()).id;
const enter = (id, pin, name = "A", device = `device-${name}-00`) => post(`/api/r/${id}/join`, { pin, name, device });
const tokenOf = async (...a) => (await (await enter(...a)).json()).token;

function open(id, token) {
  const ws = new WebSocket(`${B.replace("http", "ws")}/api/r/${id}/ws`, ["talkrr", token]);
  const queue = [], waiters = [];
  ws.onmessage = (e) => { const d = JSON.parse(e.data); waiters.length ? waiters.shift()(d) : queue.push(d); };
  const closed = new Promise((r) => (ws.onclose = (e) => r(e.code)));
  const opened = new Promise((r) => (ws.onopen = r));
  return {
    opened, closed, close: () => ws.close(),
    send: (o) => ws.send(JSON.stringify(o)),
    next: () => new Promise((r, x) => { if (queue.length) return r(queue.shift()); waiters.push(r); setTimeout(() => x(new Error("届かない")), 5000); }),
  };
}
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

test("管理 API はログインしないと使えない", async () => {
  assert.equal((await fetch(`${B}/api/admin/rooms`)).status, 401);
  assert.equal((await post("/api/admin/rooms", { name: "x", pin: "1234" })).status, 401);
  assert.equal((await post("/api/admin/login", { password: "x" }, { Origin: "https://evil.example" })).status, 403);
});

test("URL は毎回違う 22 文字で、PIN は 4 桁だけ", async () => {
  const a = await newRoom(), b = await newRoom();
  assert.match(a, /^[\w-]{22}$/);
  assert.notEqual(a, b);
  for (const pin of ["123", "12345", "abcd", 1234]) assert.equal((await admin("rooms", { name: "x", pin })).status, 400);
});

test("ページに検索よけと参照元を送らない指定が付く", async () => {
  const r = await fetch(`${B}/r/${await newRoom()}`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get("x-robots-tag"), /noindex/);
  assert.equal(r.headers.get("referrer-policy"), "no-referrer");
  assert.match(r.headers.get("content-security-policy"), /default-src 'none'/);
  assert.equal((await fetch(`${B}/`)).status, 404);
});

test("PIN を 3 回続けて間違えると 30 秒止まり、過ぎると入れる", async () => {
  const id = await newRoom("1234");
  assert.equal((await enter("A".repeat(22), "1234")).status, 404);
  const miss = async () => (await (await enter(id, "0000")).json()).error;
  // 途中で成功すると、回数は数え直し
  assert.deepEqual([await miss(), await miss()], ["bad", "bad"]);
  assert.equal((await enter(id, "1234")).status, 200);
  assert.deepEqual([await miss(), await miss(), await miss()], ["bad", "bad", "wait"]);
  const r = await enter(id, "1234");
  assert.equal(r.status, 429);
  const { seconds } = await r.json();
  assert.ok(seconds > 20 && seconds <= 30, `${seconds}`);
  await new Promise((ok) => setTimeout(ok, seconds * 1000 + 200));
  assert.equal((await enter(id, "1234")).status, 200);
});

test("同時に送っても 3 回までしか試せない。PIN の変更で解除される", async () => {
  const id = await newRoom("1234");
  const errors = await Promise.all(Array.from({ length: 10 }, async () => (await enter(id, "0000")).json()));
  assert.ok(errors.every((e) => e.error === "wait" || e.error === "bad"));
  assert.equal((await enter(id, "1234")).status, 429);
  assert.equal((await admin(`rooms/${id}`, { pin: "5678" }, "PATCH")).status, 200);
  assert.equal((await enter(id, "5678")).status, 200);
});

test("正しい PIN の入室は、何度でも失敗に数えない", async () => {
  const id = await newRoom();
  for (let i = 0; i < 8; i++) assert.equal((await enter(id, "1234")).status, 200);
});

test("発言が全員に届き、送り直しても 1 件のまま", async () => {
  const id = await newRoom();
  const a = open(id, await tokenOf(id, "1234", "A")), b = open(id, await tokenOf(id, "1234", "B"));
  await Promise.all([a.opened, b.opened]);
  a.send({ t: "send", cid: "cid-00001", text: " こんにちは " });
  const [ma, mb] = [await a.next(), await b.next()];
  assert.deepEqual([ma.m.text, ma.m.mine, ma.m.cid], ["こんにちは", true, "cid-00001"]);
  assert.deepEqual([mb.m.name, mb.m.mine, mb.m.cid], ["A", false, undefined]);
  a.send({ t: "send", cid: "cid-00001", text: "こんにちは" });
  assert.equal((await a.next()).m.id, ma.m.id);
  b.send({ t: "history" });
  const h = await b.next();
  assert.deepEqual([h.t, h.list.length, h.more], ["history", 1, false]);
  b.send({ t: "sync", after: ma.m.id });
  assert.equal((await b.next()).list.length, 0);
  a.close(); b.close();
});

test("入室中に名前を変えると、これからの発言と画像だけに付く", async () => {
  const id = await newRoom(), token = await tokenOf(id, "1234", "A");
  const a = open(id, token);
  await a.opened;
  const say = async (cid) => { a.send({ t: "send", cid, text: "x" }); return (await a.next()).m; };
  assert.equal((await say("cid-00001")).name, "A");
  a.send({ t: "name", name: "   " });
  assert.equal((await say("cid-00002")).name, "A");
  a.send({ t: "name", name: ` ${"新".repeat(30)} ` });
  const m = await say("cid-00003");
  assert.deepEqual([m.name, m.mine], ["新".repeat(20), true]);
  await fetch(`${B}/api/r/${id}/image?cid=cid-00004&w=1&h=1`, { method: "POST", body: PNG, headers: { Authorization: `Bearer ${token}` } });
  assert.equal((await a.next()).m.name, "新".repeat(20));
  a.send({ t: "history" });
  assert.equal((await a.next()).list[0].name, "A");
  a.close();
});

test("履歴は 50 件ずつ", async () => {
  const id = await newRoom();
  const a = open(id, await tokenOf(id, "1234"));
  await a.opened;
  for (let i = 0; i < 60; i++) { a.send({ t: "send", cid: `cid-${1000 + i}`, text: `${i}` }); await a.next(); }
  a.send({ t: "history" });
  const h = await a.next();
  assert.deepEqual([h.list.length, h.list[0].text, h.list[49].text, h.more], [50, "10", "59", true]);
  a.send({ t: "history", before: h.list[0].id });
  const h2 = await a.next();
  assert.deepEqual([h2.list.length, h2.more], [10, false]);
  a.close();
});

test("画像は入室した人だけが送れて見られる", async () => {
  const id = await newRoom(), token = await tokenOf(id, "1234");
  const a = open(id, token);
  await a.opened;
  const up = (body, t = token, cid = "cid-img-1") => fetch(`${B}/api/r/${id}/image?cid=${cid}&w=1&h=1`, { method: "POST", body, headers: { Authorization: `Bearer ${t}` } });
  assert.equal((await up(PNG, "bad")).status, 401);
  assert.equal((await up("<svg onload=alert(1)>")).status, 415);
  assert.equal((await up(Buffer.alloc(1_900_001))).status, 413);
  assert.equal((await up(PNG)).status, 200);
  const image = (await a.next()).m.image;
  assert.equal((await fetch(`${B}/api/r/${id}/image/${image}`)).status, 401);
  const r = await fetch(`${B}/api/r/${id}/image/${image}`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(r.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), PNG);
  const big = Buffer.concat([PNG, Buffer.alloc(1_900_000 - PNG.length)]);
  assert.equal((await up(big, token, "cid-img-2")).status, 200);
  a.close();
});

test("鍵がないと接続できず、PIN の変更・削除・退室で無効になる", async () => {
  const id = await newRoom();
  assert.equal(await open(id, "bad").closed, 4401);
  const t1 = await tokenOf(id, "1234"), a = open(id, t1);
  await a.opened;
  await admin(`rooms/${id}`, { pin: "9999" }, "PATCH");
  assert.deepEqual(await a.next(), { t: "bye", code: 4401 });
  assert.equal(await open(id, t1).closed, 4401);
  const t2 = await tokenOf(id, "9999");
  await post(`/api/r/${id}/leave`, {}, { Authorization: `Bearer ${t2}` });
  assert.equal(await open(id, t2).closed, 4401);
  const t3 = await tokenOf(id, "9999"), b = open(id, t3);
  await b.opened;
  assert.equal((await admin(`rooms/${id}`, undefined, "DELETE")).status, 200);
  assert.deepEqual(await b.next(), { t: "bye", code: 4404 });
  assert.equal((await enter(id, "9999")).status, 404);
  assert.equal(await open(id, t3).closed, 4404);
});

test("ログアウトとログインの失敗の制限", async () => {
  const r = await post("/api/admin/login", { password: PASSWORD });
  const c = { Cookie: r.headers.get("set-cookie").split(";")[0] };
  assert.equal((await fetch(`${B}/api/admin/rooms`, { headers: c })).status, 200);
  await post("/api/admin/logout", {}, c);
  assert.equal((await fetch(`${B}/api/admin/rooms`, { headers: c })).status, 401);
  for (let i = 0; i < 5; i++) assert.equal((await post("/api/admin/login", { password: "x" })).status, 401);
  assert.equal((await post("/api/admin/login", { password: PASSWORD })).status, 429);
});

test("URL の切り出し", () => {
  const urls = (s) => linkify(s).filter((p) => p.href).map((p) => p.text);
  assert.deepEqual(urls("見て https://example.com/a?b=1&c=2#d。次"), ["https://example.com/a?b=1&c=2#d"]);
  assert.deepEqual(urls("https://example.comです"), ["https://example.com"]);
  assert.deepEqual(urls("(https://example.com/a_(b)), http://x.jp."), ["https://example.com/a_(b)", "http://x.jp"]);
  assert.deepEqual(urls("javascript:alert(1) ftp://x https://"), []);
  assert.equal(linkify("a https://x.jp b").map((p) => p.text).join(""), "a https://x.jp b");
});
