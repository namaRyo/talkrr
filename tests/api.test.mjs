import { after, afterEach, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { fromBase64, keyFromHash, newKey, openKey } from "../public/crypto.js";
import { linkify } from "../public/linkify.js";

const PORT = 8799, B = `http://127.0.0.1:${PORT}`, PASSWORD = "test-password";
const dir = mkdtempSync(joinPath(tmpdir(), "talkrr-"));
let server, cookie;
const pushed = [];
const aiRequests = [];
const pushServer = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d)).on("end", () => {
    if (req.url === "/ai") {
      aiRequests.push(JSON.parse(body));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "AI の回答" } }] }));
      return;
    }
    pushed.push({ url: req.url, method: req.method, headers: req.headers, body });
    res.writeHead(req.url === "/gone" ? 410 : 201).end();
  });
});

before(async () => {
  await new Promise((r) => pushServer.listen(0, "127.0.0.1", r));
  server = spawn(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "dev", "--port", PORT, "--ip", "127.0.0.1",
    "--persist-to", dir, "--var", `ADMIN_PASSWORD:${PASSWORD}`, "--var", `AI_TEST_ORIGIN:http://127.0.0.1:${pushServer.address().port}/ai`, "--var", `PUSH_TEST_ORIGIN:http://127.0.0.1:${pushServer.address().port}`], { stdio: "pipe" });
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
  pushServer.close();
  if (server.exitCode === null) { server.kill("SIGINT"); await new Promise((r) => server.once("exit", r)); }
  rmSync(dir, { recursive: true, force: true });
});

const post = (path, body, headers = {}, method = "POST") =>
  fetch(B + path, { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...headers } });
const admin = (path, body, method) => post(`/api/admin/${path}`, body, { Cookie: cookie }, method);
const K = await openKey(newKey());
const created = new Set();
const newRoom = async (pin = "1234") => {
  const r = await admin("rooms", { name: "部屋", pin, check: K.check });
  assert.equal(r.status, 201);
  const { id } = await r.json();
  created.add(id);
  return id;
};
afterEach(async () => {
  for (const id of created) await admin(`rooms/${id}`, undefined, "DELETE");
  created.clear();
});
const enter = (id, pin, name = "A", device = `device-${name}-00`) => post(`/api/r/${id}/join`, { pin, check: K.check, device });
const tokenOf = async (...a) => (await (await enter(...a)).json()).token;

function open(id, token) {
  const ws = new WebSocket(`${B.replace("http", "ws")}/api/r/${id}/ws`, ["talkrr", token]);
  const queue = [], waiters = [];
  ws.onmessage = (e) => {
    const d = JSON.parse(e.data), i = waiters.findIndex((w) => w.match(d));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(d);
    else queue.push(d);
  };
  const closed = new Promise((r) => (ws.onclose = (e) => r(e.code)));
  const opened = new Promise((r) => (ws.onopen = r));
  return {
    opened, closed, close: () => ws.close(),
    send: (o) => ws.send(JSON.stringify(o)),
    next: (match = (d) => d.t !== "presence") => new Promise((r, x) => {
      const i = queue.findIndex(match);
      if (i >= 0) return r(queue.splice(i, 1)[0]);
      waiters.push({ match, resolve: r });
      setTimeout(() => x(new Error("届かない")), 5000);
    }),
  };
}
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

test("管理 API はログインしないと使えない", async () => {
  assert.equal((await fetch(`${B}/api/admin/rooms`)).status, 401);
  assert.equal((await post("/api/admin/rooms", { name: "x", pin: "1234" })).status, 401);
  assert.equal((await post("/api/admin/login", { password: "x" }, { Origin: "https://evil.example" })).status, 403);
});

test("URL は毎回違う 22 文字で、PIN は 4 桁だけ", async () => {
  const a = await newRoom(), b = await newRoom("1235");
  assert.match(a, /^[\w-]{22}$/);
  assert.notEqual(a, b);
  for (const pin of ["123", "12345", "abcd", 1234]) assert.equal((await admin("rooms", { name: "x", pin })).status, 400);
  for (const pin of ["0000", "9999"]) assert.equal((await admin("rooms", { name: "x", pin, check: K.check })).status, 400);
});

test("PIN は全ルームで重複できず、変更・削除で使える PIN が変わる", async () => {
  const a = await newRoom("2345"), b = await newRoom("3456");
  assert.equal((await admin("rooms", { name: "重複", pin: "2345", check: K.check })).status, 409);
  assert.equal((await admin(`rooms/${b}`, { pin: "2345" }, "PATCH")).status, 409);
  assert.equal((await enter(b, "3456")).status, 200);
  assert.equal((await admin(`rooms/${a}`, { pin: "2345" }, "PATCH")).status, 200);
  assert.equal((await admin(`rooms/${a}`, undefined, "DELETE")).status, 200);
  created.delete(a);
  assert.equal((await admin(`rooms/${b}`, { pin: "2345" }, "PATCH")).status, 200);
  assert.equal((await enter(b, "2345")).status, 200);
  await newRoom("3456");
});

test("同時に作成しても同じ PIN を使えるのは 1 部屋だけ", async () => {
  const responses = await Promise.all(Array.from({ length: 2 }, () => admin("rooms", { name: "同時", pin: "4567", check: K.check })));
  assert.deepEqual(responses.map((r) => r.status).sort(), [201, 409]);
  for (const r of responses) if (r.status === 201) created.add((await r.json()).id);
});

test("アプリの入口は、保存した鍵と PIN が一致する部屋を選ぶ", async () => {
  const a = await newRoom("2222"), b = await newRoom("3333");
  const rooms = [a, b].map((id) => ({ id, check: K.check }));
  const choose = (pin, list = rooms) => post("/api/enter", { pin, rooms: list });
  const found = await choose("3333");
  assert.equal(found.status, 200);
  assert.deepEqual(await found.json(), { id: b });
  assert.equal((await choose("2222", [{ id: b, check: K.check }])).status, 401);
  assert.equal((await choose("2222", [{ id: a, check: "A".repeat(43) }])).status, 401);
  assert.equal((await choose("2222")).status, 200);
  const ai = await choose("0000");
  assert.equal(ai.status, 200);
  assert.deepEqual(await ai.json(), { id: a });
  assert.equal((await choose("0000", [{ id: a, check: "A".repeat(43) }])).status, 401);
  assert.equal((await choose("2222")).status, 200);
  for (const rooms of [[], [{ id: a, check: "bad" }], [{ id: a, check: K.check }, { id: a, check: K.check }]]) {
    assert.equal((await post("/api/enter", { pin: "2222", rooms })).status, 400);
  }
  assert.equal((await choose("1111")).status, 401);
  assert.equal((await choose("1111")).status, 401);
  assert.equal((await choose("1111")).status, 429);
  assert.equal((await choose("2222")).status, 429);
});
test("ページに検索よけと参照元を送らない指定が付く", async () => {
  const r = await fetch(`${B}/r/${await newRoom()}`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get("x-robots-tag"), /noindex/);
  assert.equal(r.headers.get("referrer-policy"), "no-referrer");
  assert.match(r.headers.get("content-security-policy"), /default-src 'none'/);
  assert.equal((await fetch(`${B}/home`)).status, 404);
});

test("アプリとしてインストールするためのファイルを配る", async () => {
  const home = await fetch(`${B}/`);
  assert.equal(home.status, 200);
  assert.match(home.headers.get("content-security-policy"), /manifest-src 'self'/);
  const text = await home.text();
  assert.match(text, /id="join"/);
  assert.doesNotMatch(text, /id="list"/);
  assert.match(await (await fetch(`${B}/home.js`)).text(), /\/api\/enter/);
  const r = await fetch(`${B}/manifest.webmanifest`);
  assert.match(r.headers.get("content-type"), /manifest\+json/);
  const m = await r.json();
  for (const { src, sizes } of m.icons) {
    const icon = await fetch(B + src);
    assert.equal(icon.headers.get("content-type"), "image/png");
    const png = Buffer.from(await icon.arrayBuffer());
    assert.equal(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, sizes);
  }
  for (const f of ["icon-180", "badge-96"]) assert.equal((await fetch(`${B}/${f}.png`)).status, 200);
  for (const f of ["add-room.js", "jsqr.js", "jsqr-license.txt"]) assert.equal((await fetch(`${B}/${f}`)).status, 200);
});

test("PIN を 3 回続けて間違えると 30 秒止まり、過ぎると入れる", async () => {
  const id = await newRoom("1234");
  assert.equal((await enter("A".repeat(22), "1234")).status, 404);
  const miss = async () => (await (await enter(id, "9999")).json()).error;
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
  const errors = await Promise.all(Array.from({ length: 10 }, async () => (await enter(id, "9999")).json()));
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
  const body = await K.seal({ name: "A", text: "こんにちは" });
  a.send({ t: "send", cid: "cid-00001", body: "平文は受け付けない" });
  a.send({ t: "send", cid: "cid-00001", body });
  const [ma, mb] = [await a.next(), await b.next()];
  assert.deepEqual([ma.m.body, ma.m.mine, ma.m.cid], [body, true, "cid-00001"]);
  assert.deepEqual([await K.open(mb.m.body), mb.m.mine, mb.m.cid], [{ name: "A", text: "こんにちは" }, false, undefined]);
  a.send({ t: "send", cid: "cid-00001", body });
  assert.equal((await a.next()).m.id, ma.m.id);
  b.send({ t: "history" });
  const h = await b.next();
  assert.deepEqual([h.t, h.list.length, h.more], ["history", 1, false]);
  b.send({ t: "sync", after: ma.m.id });
  assert.equal((await b.next()).list.length, 0);
  a.close(); b.close();
});

test("PIN 0000 は AI 専用で、通常の発言や接続には使えない", async () => {
  const id = await newRoom();
  const chat = await (await enter(id, "1234")).json();
  assert.equal(chat.mode, "chat");
  const joined = await (await enter(id, "0000")).json();
  assert.equal(joined.mode, "ai");
  const ask = (messages, token = joined.token) => post(`/api/r/${id}/ai`, { messages }, { Authorization: `Bearer ${token}` });
  assert.equal((await ask([{ role: "user", content: "x" }], chat.token)).status, 401);
  assert.equal((await ask([{ role: "user", content: "x" }], "bad")).status, 401);
  for (const messages of [[], [{ role: "system", content: "x" }], [{ role: "user", content: "" }], [{ role: "user", content: "x" }, { role: "assistant", content: "y" }]]) {
    assert.equal((await ask(messages)).status, 400);
  }
  for (const pin of ["0000", "9999"]) assert.equal((await admin(`rooms/${id}`, { pin }, "PATCH")).status, 400);
  const first = await ask([{ role: "user", content: "こんにちは" }]);
  assert.deepEqual([first.status, (await first.json()).text], [200, "AI の回答"]);
  for (let i = 1; i < 50; i++) assert.equal((await ask([{ role: "user", content: "こんにちは" }])).status, 200);
  assert.equal((await ask([{ role: "user", content: "回数超過" }])).status, 429);
  assert.equal(aiRequests.length, 50);
  assert.equal(aiRequests[0].messages[0].role, "system");
  assert.equal(aiRequests[0].messages[1].content, "こんにちは");
  assert.equal(aiRequests[0].tool_choice, "none");
  assert.equal(await open(id, joined.token).closed, 4401);
  await post(`/api/r/${id}/leave`, {}, { Authorization: `Bearer ${joined.token}` });
  assert.equal((await ask([{ role: "user", content: "x" }])).status, 401);
});

test("既読数は読んだ端末ごとに増え、本人の発言にだけ付く", async () => {
  const id = await newRoom();
  const a = open(id, await tokenOf(id, "1234", "A")), b = open(id, await tokenOf(id, "1234", "B")), c = open(id, await tokenOf(id, "1234", "C"));
  await Promise.all([a.opened, b.opened, c.opened]);
  a.send({ t: "send", cid: "cid-00001", body: await K.seal({ name: "A", text: "こんにちは" }) });
  const [ma, mb, mc] = [await a.next(), await b.next(), await c.next()];
  assert.deepEqual([ma.m.read, mb.m.read, mc.m.read], [0, undefined, undefined]);
  b.send({ t: "read", id: ma.m.id });
  assert.deepEqual(await a.next(), { t: "read", from: 0, to: ma.m.id });
  assert.deepEqual(await c.next(), { t: "read", from: 0, to: ma.m.id });
  c.send({ t: "read", id: ma.m.id });
  assert.deepEqual(await a.next(), { t: "read", from: 0, to: ma.m.id });
  assert.deepEqual(await b.next(), { t: "read", from: 0, to: ma.m.id });
  b.send({ t: "read", id: ma.m.id }); // 同じ端末の二度目は数えない
  a.send({ t: "history" });
  const h = await a.next();
  assert.equal(h.list[0].read, 2);
  b.send({ t: "history" });
  assert.equal((await b.next()).list[0].read, undefined);
  a.close(); b.close(); c.close();
});

test("入室前の既読位置から、最初の未読発言を返す", async () => {
  const id = await newRoom();
  const a = open(id, await tokenOf(id, "1234", "A"));
  await a.opened;
  a.send({ t: "send", cid: "cid-unread-1", body: await K.seal({ text: "未読" }) });
  const sent = await a.next();
  const b = open(id, await tokenOf(id, "1234", "B"));
  await b.opened;
  b.send({ t: "history" });
  assert.equal((await b.next()).unreadId, sent.m.id);
  b.send({ t: "read", id: sent.m.id });
  await a.next();
  b.close();
  const again = open(id, await tokenOf(id, "1234", "B"));
  await again.opened;
  again.send({ t: "history" });
  assert.equal((await again.next()).unreadId, null);
  a.close(); again.close();
});

test("リアクションは他人の発言に端末ごとに1つ付けられ、付け替えと取り消しが全員に届く", async () => {
  const id = await newRoom();
  const a = open(id, await tokenOf(id, "1234", "A")), b = open(id, await tokenOf(id, "1234", "B")), c = open(id, await tokenOf(id, "1234", "C"));
  await Promise.all([a.opened, b.opened, c.opened]);
  a.send({ t: "send", cid: "cid-react-1", body: await K.seal({ text: "こんにちは" }) });
  const sent = await a.next(); await b.next(); await c.next();
  b.send({ t: "react", id: sent.m.id, emoji: "👍" });
  assert.deepEqual((await a.next()).reactions, [{ emoji: "👍", n: 1, mine: 0 }]);
  assert.deepEqual((await b.next()).reactions, [{ emoji: "👍", n: 1, mine: 1 }]);
  assert.deepEqual((await c.next()).reactions, [{ emoji: "👍", n: 1, mine: 0 }]);
  c.send({ t: "react", id: sent.m.id, emoji: "👍" });
  assert.deepEqual((await a.next()).reactions, [{ emoji: "👍", n: 2, mine: 0 }]);
  assert.deepEqual((await b.next()).reactions, [{ emoji: "👍", n: 2, mine: 1 }]);
  assert.deepEqual((await c.next()).reactions, [{ emoji: "👍", n: 2, mine: 1 }]);
  b.send({ t: "react", id: sent.m.id, emoji: "❤️" });
  assert.deepEqual((await a.next()).reactions, [{ emoji: "👍", n: 1, mine: 0 }, { emoji: "❤️", n: 1, mine: 0 }]);
  assert.deepEqual((await b.next()).reactions, [{ emoji: "👍", n: 1, mine: 0 }, { emoji: "❤️", n: 1, mine: 1 }]);
  assert.deepEqual((await c.next()).reactions, [{ emoji: "👍", n: 1, mine: 1 }, { emoji: "❤️", n: 1, mine: 0 }]);
  a.send({ t: "react", id: sent.m.id, emoji: "😱" }); // 自分の発言には付けられない
  c.send({ t: "react", id: sent.m.id, emoji: "😅" });
  assert.deepEqual((await a.next()).reactions, [{ emoji: "❤️", n: 1, mine: 0 }, { emoji: "😅", n: 1, mine: 0 }]);
  assert.deepEqual((await b.next()).reactions, [{ emoji: "❤️", n: 1, mine: 1 }, { emoji: "😅", n: 1, mine: 0 }]);
  assert.deepEqual((await c.next()).reactions, [{ emoji: "❤️", n: 1, mine: 0 }, { emoji: "😅", n: 1, mine: 1 }]);
  a.send({ t: "history" });
  assert.deepEqual((await a.next()).list[0].reactions, [{ emoji: "❤️", n: 1, mine: 0 }, { emoji: "😅", n: 1, mine: 0 }]);
  b.send({ t: "react", id: sent.m.id, emoji: "❤️" });
  assert.deepEqual((await a.next()).reactions, [{ emoji: "😅", n: 1, mine: 0 }]);
  assert.deepEqual((await b.next()).reactions, [{ emoji: "😅", n: 1, mine: 0 }]);
  assert.deepEqual((await c.next()).reactions, [{ emoji: "😅", n: 1, mine: 1 }]);
  a.close(); b.close(); c.close();
});

test("配達済みの暗号文は全端末の保存確認後にサーバーから消える", async () => {
  const id = await newRoom();
  const a = open(id, await tokenOf(id, "1234", "A")), b = open(id, await tokenOf(id, "1234", "B"));
  await Promise.all([a.opened, b.opened]);
  a.send({ t: "send", cid: "cid-delivery", body: await K.seal({ text: "配達" }) });
  const sent = await a.next(); await b.next();
  a.send({ t: "ack", id: sent.m.id });
  b.send({ t: "history" });
  assert.equal((await b.next()).list.length, 1);
  b.send({ t: "ack", id: sent.m.id });
  b.send({ t: "history" });
  assert.equal((await b.next()).list.length, 0);
  a.send({ t: "history" });
  assert.equal((await a.next()).list.length, 0);
  b.send({ t: "read", id: sent.m.id });
  assert.deepEqual(await a.next(), { t: "read", from: 0, to: sent.m.id });
  a.send({ t: "del", id: sent.m.id });
  assert.deepEqual(await b.next(), { t: "del", id: sent.m.id });
  a.close(); b.close();
});

test("オンライン人数と入力中の状態が相手に届く", async () => {
  const id = await newRoom();
  const a = open(id, await tokenOf(id, "1234", "A"));
  await a.opened;
  assert.equal((await a.next((d) => d.t === "presence")).online, 1);
  const b = open(id, await tokenOf(id, "1234", "B"));
  await b.opened;
  assert.equal((await a.next((d) => d.t === "presence")).online, 2);
  b.send({ t: "typing", typing: true });
  const typing = await a.next();
  assert.equal(typing.t, "typing");
  assert.equal(typing.typing, true);
  b.send({ t: "typing", typing: false });
  assert.equal((await a.next()).typing, false);
  b.close();
  assert.equal((await a.next((d) => d.t === "presence")).online, 1);
  a.close(); b.close();
});

test("履歴は 50 件ずつ", async () => {
  const id = await newRoom();
  const a = open(id, await tokenOf(id, "1234"));
  await a.opened;
  for (let i = 0; i < 60; i++) { a.send({ t: "send", cid: `cid-${1000 + i}`, body: await K.seal(i) }); await a.next(); }
  a.send({ t: "history" });
  const h = await a.next();
  assert.deepEqual([h.list.length, await K.open(h.list[0].body), await K.open(h.list[49].body), h.more], [50, 10, 59, true]);
  a.send({ t: "history", before: h.list[0].id });
  const h2 = await a.next();
  assert.deepEqual([h2.list.length, h2.more], [10, false]);
  a.close();
});

test("画像は入室した人だけが送れて見られ、暗号文のまま保存される", async () => {
  const id = await newRoom(), token = await tokenOf(id, "1234");
  const a = open(id, token);
  await a.opened;
  const { iv, data } = await K.sealBytes(PNG);
  const message = await K.seal({ name: "A", w: 1, h: 1, type: "image/png", iv });
  const up = (body, t = token, cid = "cid-img-1", m = message) => fetch(`${B}/api/r/${id}/image?cid=${cid}`, { method: "POST", body, headers: { Authorization: `Bearer ${t}`, "X-Message": m } });
  assert.equal((await up(data, "bad")).status, 401);
  assert.equal((await up(data, token, "cid-img-1", "x")).status, 400);
  assert.equal((await up(Buffer.alloc(1_900_017))).status, 413);
  assert.equal((await up(data)).status, 200);
  const m = (await a.next()).m;
  assert.equal((await fetch(`${B}/api/r/${id}/image/${m.image}`)).status, 401);
  const r = await fetch(`${B}/api/r/${id}/image/${m.image}`, { headers: { Authorization: `Bearer ${token}` } });
  const got = await r.arrayBuffer();
  assert.ok(!Buffer.from(got).includes("PNG"));
  assert.deepEqual(Buffer.from(await K.openBytes((await K.open(m.body)).iv, got)), PNG);
  assert.equal((await up(Buffer.alloc(1_900_016), token, "cid-img-2")).status, 200);
  a.close();
});

test("URL の鍵がないと、PIN が正しくても入れず、PIN の当たり外れも分からない", async () => {
  const id = await newRoom("1234");
  const other = (await openKey(newKey())).check;
  for (const check of [other, "", undefined]) for (const pin of ["1234", "0000", "0000", "0000"]) {
    const r = await post(`/api/r/${id}/join`, { pin, check, device: "device-A-00" });
    assert.deepEqual([r.status, await r.json()], [403, { error: "key" }]);
  }
  assert.equal((await enter(id, "1234")).status, 200);
  assert.deepEqual(await (await admin(`rooms/${id}/check`, { check: K.check })).json(), { ok: true });
  assert.deepEqual(await (await admin(`rooms/${id}/check`, { check: other })).json(), { ok: false });
  assert.equal((await admin("rooms", { name: "x", pin: "1234" })).status, 400);
});

test("通知: 本人以外の登録先にだけ、中身のない署名付きの合図を送る", async () => {
  const id = await newRoom(), joined = await (await enter(id, "1234", "A")).json();
  const tb = await tokenOf(id, "1234", "B");
  const b = open(id, tb);
  await b.opened;
  const push = (token, endpoint, method = "POST") => post(`/api/r/${id}/push`, { endpoint }, { Authorization: `Bearer ${token}` }, method);
  const E = (name) => `http://127.0.0.1:${pushServer.address().port}/${name}`;
  assert.equal((await push("bad", E("a"))).status, 401);
  for (const bad of ["http://fcm.googleapis.com/x", "https://evil.example/x", "https://fcm.googleapis.com.evil.example/", "https://evilgoogleapis.com/", "https://a@fcm.googleapis.com/", "", "x"]) {
    assert.equal((await push(joined.token, bad)).status, 400, bad);
  }
  assert.equal((await push(joined.token, "https://fcm.googleapis.com/fcm/send/x")).status, 200);
  assert.equal((await push(joined.token, "https://fcm.googleapis.com/fcm/send/x", "DELETE")).status, 200);
  for (const n of ["a", "gone"]) assert.equal((await push(joined.token, E(n))).status, 200);
  assert.equal((await push(tb, E("b"))).status, 200);
  pushed.length = 0;
  const say = async (cid) => { b.send({ t: "send", cid, body: await K.seal("x") }); await b.next(); await new Promise((r) => setTimeout(r, 700)); };
  await say("cid-00001");
  assert.deepEqual(pushed.map((p) => p.url).sort(), ["/a", "/gone"]);
  const p = pushed.find((x) => x.url === "/a");
  assert.deepEqual([p.method, p.body, p.headers.urgency, p.headers.ttl], ["POST", "", "high", "86400"]);
  const [, jwt, k] = p.headers.authorization.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.equal(k, joined.pushKey);
  const [h, c, s] = jwt.split(".");
  const key = await crypto.subtle.importKey("raw", fromBase64(k), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, fromBase64(s), new TextEncoder().encode(`${h}.${c}`)));
  const claims = JSON.parse(Buffer.from(c, "base64url"));
  assert.equal(claims.aud, new URL(E("a")).origin);
  assert.ok(claims.exp * 1000 > Date.now() && claims.exp * 1000 < Date.now() + 24 * 3600_000);
  // 退室しても届く。無効になった登録は消える
  await post(`/api/r/${id}/leave`, {}, { Authorization: `Bearer ${joined.token}` });
  pushed.length = 0;
  await say("cid-00002");
  assert.deepEqual(pushed.map((x) => x.url), ["/a"]);
  // 解除と PIN の変更で止まる
  const a2 = await (await enter(id, "1234", "A")).json();
  assert.equal(a2.pushKey, joined.pushKey);
  assert.equal((await push(a2.token, E("a"), "DELETE")).status, 200);
  pushed.length = 0;
  await say("cid-00003");
  assert.equal(pushed.length, 0);
  await push(a2.token, E("a"));
  await admin(`rooms/${id}`, { pin: "5678" }, "PATCH");
  const c2 = open(id, await tokenOf(id, "5678", "B"));
  await c2.opened;
  c2.send({ t: "send", cid: "cid-00004", body: await K.seal("x") });
  await c2.next(); await new Promise((r) => setTimeout(r, 500));
  assert.equal(pushed.length, 0);
  c2.close();
});

test("発言と画像は、投稿した本人だけが削除できる", async () => {
  const id = await newRoom(), ta = await tokenOf(id, "1234", "A"), a = open(id, ta), b = open(id, await tokenOf(id, "1234", "B"));
  await Promise.all([a.opened, b.opened]);
  const both = async () => [await a.next(), await b.next()];
  a.send({ t: "send", cid: "cid-00001", body: await K.seal("1") }); await both();
  const { iv, data } = await K.sealBytes(PNG);
  await fetch(`${B}/api/r/${id}/image?cid=cid-00002`, { method: "POST", body: data, headers: { Authorization: `Bearer ${ta}`, "X-Message": await K.seal({ iv }) } });
  const [{ m }] = await both();
  const image = () => fetch(`${B}/api/r/${id}/image/${m.image}`, { headers: { Authorization: `Bearer ${ta}` } }).then((r) => r.status);
  assert.equal(await image(), 200);
  // 他人の発言は消せない
  b.send({ t: "del", id: 1 }); b.send({ t: "del", id: m.id }); b.send({ t: "del", id: "1" });
  b.send({ t: "history" });
  assert.deepEqual([(await b.next()).list.length, await image()], [2, 200]);
  a.send({ t: "del", id: m.id });
  assert.deepEqual(await both(), [{ t: "del", id: m.id }, { t: "del", id: m.id }]);
  assert.equal(await image(), 404);
  a.send({ t: "del", id: m.id }); // 2 回目は何も起きない
  a.send({ t: "sync", after: 0 });
  const s = await a.next();
  assert.deepEqual([s.t, s.list.map((x) => x.id), s.gone], ["sync", [1], [m.id]]);
  b.send({ t: "history" });
  assert.deepEqual((await b.next()).gone, [m.id]);
  // 消した番号は使い回さない
  a.send({ t: "send", cid: "cid-00003", body: await K.seal("3") });
  assert.equal((await both())[0].m.id, m.id + 1);
  a.close(); b.close();
});

test("サーバーの保存ファイルに平文が残らない", async () => {
  const id = await newRoom(), a = open(id, await tokenOf(id, "1234"));
  await a.opened;
  const body = await K.seal({ name: "HIMITSU-NAME", text: "HIMITSU-TEXT" });
  a.send({ t: "send", cid: "cid-00001", body });
  await a.next();
  a.close();
  const all = Buffer.concat(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile())
    .map((f) => readFileSync(joinPath(f.parentPath, f.name))));
  assert.ok(all.includes(body), "暗号文は保存されている");
  assert.ok(!all.includes("HIMITSU"));
});

test("暗号化: 鍵違いと改ざんは開けず、同じ発言でも毎回違う暗号文になる", async () => {
  const text = await K.seal({ text: "あ" });
  assert.notEqual(text, await K.seal({ text: "あ" }));
  await assert.rejects(async () => (await openKey(newKey())).open(text));
  const broken = text.slice(0, 20) + (text[20] === "A" ? "B" : "A") + text.slice(21);
  await assert.rejects(K.open(broken));
  const x = await K.sealBytes(PNG), y = await K.sealBytes(PNG);
  await assert.rejects(K.openBytes(x.iv, y.data));
  const key = newKey();
  assert.equal(fromBase64(key).length, 32);
  assert.deepEqual([keyFromHash(`#${key}`), keyFromHash(""), keyFromHash(`#${key.slice(0, 42)}`)], [key, null, null]);
  // どんな文字で 4000 字書いても、サーバーの上限に収まる
  for (const c of ["あ", "\n", "\u0001", "😀"]) assert.ok((await K.seal({ name: "😀".repeat(10), text: c.repeat(4000 / c.length) })).length <= 40_000);
});

test("鍵がないと接続できず、PIN の変更・削除・退室で無効になる", async () => {
  const id = await newRoom();
  assert.equal(await open(id, "bad").closed, 4401);
  const t1 = await tokenOf(id, "1234"), a = open(id, t1);
  await a.opened;
  await admin(`rooms/${id}`, { pin: "5678" }, "PATCH");
  assert.deepEqual(await a.next(), { t: "bye", code: 4401 });
  assert.equal(await open(id, t1).closed, 4401);
  const t2 = await tokenOf(id, "5678");
  await post(`/api/r/${id}/leave`, {}, { Authorization: `Bearer ${t2}` });
  assert.equal(await open(id, t2).closed, 4401);
  const t3 = await tokenOf(id, "5678"), b = open(id, t3);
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
