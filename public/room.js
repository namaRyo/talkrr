import { fromBase64, keyFromHash, openKey } from "/crypto.js";
import { linkify } from "/linkify.js";
import { canPrompt, install, installed, ios, knownRooms, setupInstall } from "/app.js";
import { deleteLocalRoom, deleteMessage, localMessages, saveMessage, deleteLocalHistory } from "/local.js";
import { clearBurnPin, hasBurnPin, isBurnPin, setBurnPin } from "/burn.js";

const $ = (s) => document.querySelector(s);
const base = `/api/r/${location.pathname.split("/")[2]}`;
const MAX_IMAGE = 1_900_000;
const uuid = () => crypto.randomUUID();
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* 保存できなくても使える */ } },
  remove(k) { try { localStorage.removeItem(k); } catch { /* 保存していない */ } },
};

// PIN と入室の鍵はメモリだけに置く。開き直すと消えるので、毎回 PIN が要る
let token = null;
let joined = false; // 発言を表示している間だけ true
let aiMode = false;
let pushKey = ""; // 通知の登録に使う、この部屋の公開鍵
let draft = "";
let ws = null;
let lastId = 0;
let readId = 0;
let oldestId = null;
let historyRead = false;
let retry = 0;
let retryTimer = 0;
let unread = 0;
let unreadFrom = null;
let epoch = 0; // 退室するたびに増やし、復号中だった発言を捨てる
const pending = new Map(); // cid -> { body, el }。body は暗号文
const seen = new Set();
const known = new Map(); // 番号 -> 表示済みの発言。引用の表示に使う
const gone = new Set(); // 削除された発言の番号
let replyTo = null;
let jumpTo = null;

// ---- 鍵 ----

// 鍵は URL の # の後ろにある。ブラウザはこの部分をサーバーに送らない
// 一度入室すると部屋ごとに保存し、次からは # がなくても開ける（管理画面と同じ場所なので、そちらでも URL を出せる）
const ROOM_ID = location.pathname.split("/")[2];
const KEY_KEY = `key:${ROOM_ID}`, ROOM_KEY = `room:${ROOM_ID}`, AI_KEY = `ai:${ROOM_ID}`;
const keyText = keyFromHash(location.hash) ?? keyFromHash(store.get(KEY_KEY) ?? "");
const keyReady = keyText ? openKey(keyText) : null;
addEventListener("hashchange", () => location.reload());
// PIN を入れるまでは、何のページか分からないようにする。エラーも英語の短い言葉だけにする
const GATE_TITLE = "ENTER PIN";
const NO_KEY = "INVALID LINK"; // URL の # より後ろが欠けている
let burned = false;
try { burned = sessionStorage.getItem("burned") === "1"; sessionStorage.removeItem("burned"); } catch { /* 表示名だけのフラグ */ }
if (!keyText) {
  $("#join .error").textContent = burned ? "NOT AVAILABLE" : NO_KEY;
  for (const el of $("#join").elements) el.disabled = true;
}

// ---- 入室 ----

const device = store.get("device") ?? uuid();
store.set("device", device);
let myName = "";
// 別のチャットの名前をうっかり使わないよう、チャットごとに保存し、初めてのチャットでは空欄にする
const NAME_KEY = `name:${ROOM_ID}`;

/** 名前はブラウザに保存し、次からは聞かない */
function setName(name) {
  myName = name;
  store.set(NAME_KEY, name);
  $("#rename").value = name;
}

// ---- 設定（部屋ごと・ブラウザごと） ----

const LOCK_KEY = `autolock:${ROOM_ID}`, NOTIFY_KEY = `notify:${ROOM_ID}`;
let autoLock = store.get(LOCK_KEY) !== "off"; // 初めはオン
$("#autolock").checked = autoLock;

$("#open-settings").addEventListener("click", () => {
  $("#rename").value = myName;
  showBurnSettings();
  $("#all-rooms").hidden = knownRooms().length < 2;
  showInstall();
  $("#settings").showModal();
});
$("#close-settings").addEventListener("click", () => $("#settings").close());
$("#settings").addEventListener("click", (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
// 変えた名前は、これからの発言に付く。空にした時は元に戻す
$("#rename").addEventListener("change", (e) => setName(e.target.value.trim().slice(0, 20) || myName));
$("#rename").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) e.target.blur(); });
$("#autolock").addEventListener("change", (e) => {
  autoLock = e.target.checked;
  store.set(LOCK_KEY, autoLock ? "on" : "off");
});

function showBurnSettings() {
  const enabled = hasBurnPin();
  $("#burn-enabled").checked = enabled;
  $("#burn-setup").hidden = !enabled;
  $("#burn-pin").value = "";
}
$("#burn-enabled").addEventListener("change", (e) => {
  if (!e.target.checked) {
    clearBurnPin(); showBurnSettings();
    return;
  }
  if (!confirm("緊急削除 PIN を有効にしますか？\nその PIN を入力すると、確認なしでこのブラウザの全ルームの履歴・画像・鍵が消えます。")) {
    e.target.checked = false;
    return;
  }
  $("#burn-setup").hidden = false;
  $("#burn-pin").focus();
});
$("#burn-pin").addEventListener("change", async (e) => {
  const pin = e.target.value;
  if (!/^\d{4}$/.test(pin) || pin === "0000") {
    alert("0000 以外の 4 桁の数字を入力してください。");
    e.target.select();
    return;
  }
  try {
    await setBurnPin(pin);
    showBurnSettings();
    toast("緊急削除 PIN を設定しました");
  } catch { alert("保存できませんでした。もう一度試してください。"); }
});

// ---- アプリとしてのインストール ----

function showInstall() {
  $("#install").hidden = installed();
  $("#install-button").hidden = !canPrompt();
  $("#install-help").hidden = canPrompt();
  $("#install-help").textContent = ios
    ? "アプリとして使うには、共有ボタン →「ホーム画面に追加」を押してください（部屋ごとに追加します）。"
    : "アプリとして使うには、ブラウザのメニュー →「ホーム画面に追加」か「インストール」を押してください。";
}
setupInstall(showInstall);
$("#install-button").addEventListener("click", () => install().catch(console.error).finally(showInstall));
// iPhone では今の URL がそのままアプリの入口になる。保存した鍵で開いた時も、URL に鍵を戻しておく
if (ios && keyText && !keyFromHash(location.hash)) window.history.replaceState(null, "", `#${keyText}`);

// ---- AI（PIN 0000）----

let aiMessages = [];
try {
  const saved = JSON.parse(store.get(AI_KEY) ?? "[]");
  if (Array.isArray(saved)) aiMessages = saved.filter((m) => m && ["user", "assistant"].includes(m.role) && typeof m.content === "string").slice(-20);
} catch { /* 保存が壊れていても新しく始める */ }
let aiBusy = false;

function showAIHistory() {
  $("#ai-list").replaceChildren(...aiMessages.map((m) => {
    const el = node("div", `msg${m.role === "user" ? " mine" : ""}`);
    el.append(node("div", "bubble", m.content));
    return el;
  }));
  const log = $("#ai-log");
  log.scrollTop = log.scrollHeight;
}
function saveAI() {
  aiMessages = aiMessages.slice(-20);
  store.set(AI_KEY, JSON.stringify(aiMessages));
  showAIHistory();
}
function aiStatus(text) {
  $("#ai-status").textContent = text;
  $("#ai-status").hidden = !text;
}
function enterAI() {
  aiMode = true;
  $("#ai").hidden = false;
  document.title = "AI - talkrr";
  showAIHistory();
  $("#ai-text").focus();
}
$("#ai-exit").addEventListener("click", () => { leave(); kick(""); });
$("#ai-compose").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#ai-text");
  const value = input.value.trim();
  if (!value || aiBusy || !aiMode) return;
  const user = { role: "user", content: value };
  aiMessages.push(user);
  saveAI();
  input.value = "";
  aiBusy = true;
  $("#ai-compose button").disabled = true;
  aiStatus("AI が考えています…");
  try {
    const res = await fetch(`${base}/ai`, {
      method: "POST", headers: { ...auth(), "Content-Type": "application/json" },
      body: JSON.stringify({ messages: aiMessages }),
    });
    const data = await res.json();
    if (!res.ok) {
      if (res.status === 401) gate();
      throw new Error(data.error === "limit" ? "今日の AI 利用回数に達しました。また明日試してください。" : "AI と通信できませんでした。もう一度試してください。");
    }
    if (typeof data.text !== "string" || !data.text) throw new Error("AI から回答がありませんでした。もう一度試してください。");
    aiMessages.push({ role: "assistant", content: data.text });
    saveAI();
    aiStatus("");
  } catch (error) {
    if (aiMessages.at(-1) === user) { aiMessages.pop(); saveAI(); }
    if (aiMode) { input.value = value; aiStatus(error.message); }
  } finally {
    aiBusy = false;
    $("#ai-compose button").disabled = false;
    if (aiMode) input.focus();
  }
});

// ---- PIN ----

const pinInput = $("#pin");
const gateError = $("#join .error");
let joining = false;

// 4 桁そろったら、ボタンを押さなくても入る。全角の数字は半角に直す
function typed(e) {
  if (e.isComposing) return;
  pinInput.value = pinInput.value.normalize("NFKC").replace(/\D/g, "").slice(0, 4);
  if (pinInput.value.length === 4) $("#join").requestSubmit();
}
pinInput.addEventListener("input", typed);
pinInput.addEventListener("compositionend", typed);

$("#join").addEventListener("submit", async (e) => {
  e.preventDefault();
  const pin = pinInput.value;
  if (/^\d{4}$/.test(pin) && await isBurnPin(pin)) { await burnAll(); return; }
  if (joining || holding || !keyReady || !/^\d{4}$/.test(pin)) return;
  joining = true;
  gateError.textContent = "";
  try {
    const { check } = await keyReady;
    const res = await fetch(`${base}/join`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin, check, device }),
    });
    const data = await res.json();
    if (res.ok) {
      token = data.token;
      pushKey = data.pushKey;
      store.set(KEY_KEY, keyText); // 正しい鍵だと確かめられた時だけ保存する
      store.set(ROOM_KEY, data.room);
      $("#chat h1").textContent = data.room;
      $("#gate").hidden = true;
      if (data.mode === "ai") {
        enterAI();
      } else {
        const name = myName || store.get(NAME_KEY);
        if (name) enter(name);
        else { $("#naming").hidden = false; $("#naming input").focus(); }
      }
    } else if (data.error === "wait") {
      hold(data.seconds);
    } else {
      if (data.error === "gone") forget();
      gateError.textContent = { locked: "TRY AGAIN LATER", gone: "NOT AVAILABLE", key: NO_KEY }[data.error] ?? "INCORRECT PIN";
    }
  } catch { gateError.textContent = "CONNECTION ERROR"; }
  pinInput.value = "";
  joining = false;
  if (!token && !holding) pinInput.focus();
});

$("#naming form").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = e.target.elements.name.value.trim();
  if (name && token) enter(name);
});

function enter(name) {
  setName(name);
  joined = true;
  entered.forEach((go) => go()); entered = [];
  $("#naming").hidden = true; $("#chat").hidden = false;
  title();
  $("#text").value = draft; draft = ""; grow();
  $("#waiting").append(...[...pending.values()].map((p) => p.el));
  $("#text").focus();
  const started = epoch;
  localMessages(ROOM_ID, keyReady).then((list) => {
    if (started !== epoch) return;
    for (const m of list) place(m);
    oldestId = list[0]?.id ?? 0;
    lastId = list.at(-1)?.id ?? 0;
    $("#older").hidden = true;
    days(); toBottom();
    connect();
  }).catch((error) => {
    console.error(error);
    if (started === epoch) { status("ブラウザに履歴を保存できません。サイトの保存容量を確認してください。"); connect(); }
  });
  closeNotices();
  if (notifyOn) subscribe().catch(console.error); // 登録は切れることがあるので、入室のたびに確かめる
}
let entered = [];
/** 入室しているならすぐに、ロック中なら PIN を入れた後に進む */
const whenJoined = () => (joined ? Promise.resolve() : new Promise((go) => entered.push(go)));

$("#exit").addEventListener("click", () => {
  if (pending.size && !confirm("まだ送れていない発言があります。退室しますか？")) return;
  leave();
  kick("");
});
/** 鍵をサーバー側でも無効にする。ページを閉じる時にも届くよう keepalive を付ける */
function leave() {
  if (token) fetch(`${base}/leave`, { method: "POST", headers: auth(), keepalive: true }).catch(() => {});
}

/** PIN を続けて間違えた時に、残り秒数を出して入力を止める（サーバー側でも止めている） */
let holding = 0;
function hold(seconds) {
  const until = Date.now() + seconds * 1000;
  const tick = () => {
    const left = Math.ceil((until - Date.now()) / 1000);
    if (left > 0) { gateError.textContent = `TRY AGAIN IN ${left}`; return; }
    clearInterval(holding); holding = 0;
    pinInput.disabled = false;
    gateError.textContent = "";
    pinInput.focus();
  };
  pinInput.disabled = true;
  clearInterval(holding);
  holding = setInterval(tick, 250);
  tick();
}

async function burnAll() {
  token = null; joined = false; epoch++;
  disconnect();
  try { localStorage.clear(); } catch { /* IndexedDB の履歴は続けて消す */ }
  window.history.replaceState(null, "", location.pathname);
  await new Promise((resolve) => setTimeout(resolve, 150));
  await deleteLocalHistory().catch(console.error);
  if ("serviceWorker" in navigator) {
    const registrations = await navigator.serviceWorker.getRegistrations().catch(() => []);
    await Promise.allSettled(registrations.map(async (registration) => {
      const notifications = await registration.getNotifications();
      notifications.forEach((notification) => notification.close());
      const subscription = await registration.pushManager.getSubscription();
      await subscription?.unsubscribe();
      await registration.unregister();
    }));
  }
  await caches.delete("rooms").catch(() => {});
  try { sessionStorage.setItem("burned", "1"); } catch { /* 再読み込み後の表示だけに使う */ }
  location.reload();
}

/** 削除された部屋の鍵と名前を、ブラウザから消す */
function forget() {
  for (const k of [KEY_KEY, ROOM_KEY, NAME_KEY, LOCK_KEY, NOTIFY_KEY, AI_KEY]) store.remove(k);
  deleteLocalRoom(ROOM_ID).catch(console.error);
  registration().then((r) => r && Promise.all([r.unregister(), removeRoomName()])).catch(() => {});
}

function disconnect() {
  clearTimeout(retryTimer);
  const socket = ws;
  ws = null;
  socket?.close();
}

/** 入室の画面に戻す。表示中の発言は消す。書きかけと送信中のものは、PIN を入れた後に続きから使えるよう残す */
function gate(message = "") {
  stopTyping();
  token = null; joined = false; aiMode = false; epoch++; lastId = 0; readId = 0; oldestId = null; historyRead = false; unread = 0; unreadFrom = null; retry = 0;
  if (!$("#chat").hidden) draft = $("#text").value;
  seen.clear(); known.clear(); gone.clear(); setReply(null); jumpTo = null; title();
  for (const url of images.values()) url.then(URL.revokeObjectURL, () => {});
  images.clear();
  $("#list").replaceChildren(); $("#waiting").replaceChildren();
  $("#viewer").close(); $("#settings").close();
  $("#text").value = ""; status(""); resetPresence();
  $("#chat h1").textContent = "";
  $("#chat").hidden = $("#naming").hidden = true; $("#gate").hidden = false;
  $("#ai").hidden = true;
  aiStatus("");
  gateError.textContent = message;
  pinInput.focus();
}

/** 退室。残していたものもすべて捨てる */
function kick(message) {
  disconnect();
  gate(message);
  pending.clear(); entered = []; draft = "";
}

/** 自動退室。画面が隠れたら、PIN の入力からやり直しにする */
function lock() {
  if (!token) return;
  leave();
  disconnect();
  gate();
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { if (autoLock || !joined) lock(); }
  else if (!joined && !$("#gate").hidden) pinInput.focus();
});

// 「戻る」で復元されたページは、PIN を入れずに中身が見えてしまうので読み直す
addEventListener("pageshow", (e) => { if (e.persisted) location.reload(); });
addEventListener("pagehide", leave);
addEventListener("storage", (e) => { if (e.key === null) location.reload(); });

const auth = () => ({ Authorization: `Bearer ${token}` });

// ---- 接続 ----

function connect() {
  clearTimeout(retryTimer);
  const socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}${base}/ws`, ["talkrr", token]);
  ws = socket;
  let alive = true;
  const beat = setInterval(() => {
    if (!alive) return drop();
    alive = false;
    if (socket.readyState === 1) socket.send("ping");
  }, 25_000);

  // 回線が黙って切れた時は close が来ないので、自分で見切りをつける
  function drop(code) {
    clearInterval(beat);
    if (ws !== socket) return;
    ws = null;
    socket.close();
    if (!token) return;
    if (code === 4401) return gate(); // PIN が変わったなど
    if (code === 4404) { forget(); return kick("NOT AVAILABLE"); }
    status("接続が切れました。つなぎ直しています…"); resetPresence();
    reconnectLater();
  }
  socket.onclose = (e) => drop(e.code);
  socket.onopen = () => {
    retry = 0; readId = 0;
    status(""); jumpTo = null;
    send({ t: "history" });
    for (const [cid, p] of pending) if (p.body) send({ t: "send", cid, body: p.body });
  };
  socket.onmessage = (e) => {
    alive = true;
    if (e.data === "pong" || ws !== socket) return;
    const d = JSON.parse(e.data);
    if (d.t === "bye") return drop(d.code);
    if (d.t === "presence") { showPresence(d.online); return; }
    if (d.t === "typing") { showTyping(d.from, d.typing); return; }
    if (d.t === "read") {
      const started = epoch;
      inbox = inbox.then(() => { if (started === epoch) updateReads(d.from, d.to); }).catch(console.error);
      return;
    }
    if (d.t === "react") {
      const started = epoch;
      inbox = inbox.then(() => { if (started === epoch) updateReactions(d.id, d.reactions); }).catch(console.error);
      return;
    }
    if (d.t === "sync" && d.more) send({ t: "sync", after: d.list.at(-1).id });
    // 復号には時間がかかるので、届いた順に 1 つずつ処理する
    const started = epoch;
    inbox = inbox.then(async () => {
      if (d.t === "del") { if (started === epoch) removeAll([d.id]); return; }
      const list = await Promise.all((d.t === "msg" ? [d.m] : d.list).map(decrypt));
      if (started !== epoch) return;
      for (const m of list) await persist(m);
      if (d.gone) removeAll(d.gone);
      if (d.t === "history") history(list, d); else receive(list);
    }).catch((error) => {
      console.error(error);
      if (started === epoch) {
        status("受信した発言を保存できませんでした。つなぎ直しています…");
        disconnect(); reconnectLater();
      }
    });
  };
}
let inbox = Promise.resolve();
function reconnectLater() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(connect, Math.min(30_000, 1000 * 2 ** retry++));
}

/** 暗号文を開いて、表示に要るものを足す。開けないものは、その旨を表示する */
async function decrypt(m) {
  try {
    const v = await (await keyReady).open(m.body);
    const name = String(v.name ?? "").slice(0, 20);
    const reply = quoted(v.reply);
    if (!m.image) return { ...m, name, reply, text: String(v.text ?? "") };
    const size = (n) => Math.min(20000, Math.max(1, Number(n) || 1));
    return { ...m, name, reply, w: size(v.w), h: size(v.h), type: imageType(v.type), iv: String(v.iv) };
  } catch { return { ...m, broken: true, image: null, name: "", text: "（この発言は復号できません）" }; }
}
async function persist(m) {
  if (m.image && !m.broken && !m.data) {
    const response = await fetch(`${base}/image/${m.image}`, { headers: auth() });
    if (!response.ok) throw new Error(`画像を受信できません (${response.status})`);
    m.data = await response.arrayBuffer();
  }
  await saveMessage(ROOM_ID, m, keyReady);
  send({ t: "ack", id: m.id });
}
function send(o) {
  if (ws?.readyState !== 1) return false;
  ws.send(JSON.stringify(o));
  return true;
}
function sendRead() {
  if (!joined || !looking() || lastId <= readId) return;
  if (send({ t: "read", id: lastId })) readId = lastId;
}
function reconnectNow() { if (joined && !ws) { retry = 0; connect(); } }
addEventListener("online", reconnectNow);

function status(text) {
  $("#status").textContent = text;
  $("#status").hidden = !text;
}

const typingMembers = new Map();
function showPresence(online) {
  const others = Math.max(0, Number(online) - 1);
  $("#presence").hidden = !others;
  $("#presence").textContent = `オンライン${others > 1 ? ` ${others}` : ""}`;
}
function showTyping(member, typing) {
  clearTimeout(typingMembers.get(member));
  if (typing) typingMembers.set(member, setTimeout(() => showTyping(member, false), 4000));
  else typingMembers.delete(member);
  $("#typing").hidden = typingMembers.size === 0;
}
function resetPresence() {
  $("#presence").hidden = true;
  for (const timer of typingMembers.values()) clearTimeout(timer);
  typingMembers.clear();
  $("#typing").hidden = true;
}

// ---- 引用返信 ----

const imageType = (t) => (IMAGE_TYPES.includes(t) ? t : "image/jpeg");

/** 発言に付ける引用。元の発言が読み込まれていなくても出せるように、要点も一緒に送る（暗号化の対象） */
function quoteOf(m) {
  const q = { id: m.id, name: m.name };
  return m.image ? { ...q, image: m.image, iv: m.iv, type: m.type } : { ...q, text: m.text.slice(0, 100) };
}

/** 届いた引用の形を確かめる */
function quoted(q) {
  if (!q || !Number.isSafeInteger(q.id)) return null;
  const out = { id: q.id, name: String(q.name ?? "").slice(0, 20) };
  if (/^[\w-]{22}$/.test(q.image)) return { ...out, image: q.image, iv: String(q.iv), type: imageType(q.type) };
  return { ...out, text: String(q.text ?? "").slice(0, 100) };
}

function quoteBox(reply, tag = "button") {
  // 手元に元の発言があればそちらを出す（引用を書き換えて送られても、だまされない）
  if (gone.has(reply.id)) {
    const box = node("div", "quote", "削除された発言");
    box.dataset.id = reply.id;
    return box;
  }
  const orig = known.get(reply.id);
  const q = orig ? quoteOf(orig) : reply;
  const box = node(tag, "quote"), words = node("div");
  box.dataset.id = reply.id;
  words.append(node("strong", "", q.name), node("span", "", q.image ? "画像" : q.text));
  if (q.image) {
    const img = node("img");
    img.alt = "";
    loadImage({ ...q, data: orig?.data }).then((url) => { img.src = url; box.prepend(img); }, () => {});
  }
  box.append(words);
  if (tag === "button") {
    box.type = "button"; box.title = "元の発言へ";
    box.addEventListener("click", () => jump(reply.id));
  }
  return box;
}

/** 削除された発言を画面から消し、それを引用した返信の表示も直す */
function removeAll(ids) {
  const fresh = ids.filter((id) => !gone.has(id));
  if (!fresh.length) return;
  for (const id of fresh) {
    if (id === unreadFrom) {
      const next = [...$("#list").querySelectorAll(".msg")].find((el) => Number(el.dataset.id) > id);
      unreadFrom = next ? Number(next.dataset.id) : null;
    }
    gone.add(id); seen.add(id);
    const m = known.get(id);
    known.delete(id);
    deleteMessage(ROOM_ID, id).catch(console.error);
    $("#list").querySelector(`.msg[data-id="${id}"]`)?.remove();
    if (m?.image && images.has(m.image)) {
      const image = images.get(m.image);
      images.delete(m.image);
      image.then((url) => {
        if ($("#viewer img").src === url) $("#viewer").close();
        URL.revokeObjectURL(url);
      }, () => {});
    }
    if (replyTo?.id === id) setReply(null);
    document.querySelectorAll(`.quote[data-id="${id}"]`).forEach((q) => q.replaceWith(quoteBox({ id })));
  }
  days();
}

function setReply(m) {
  replyTo = m ? quoteOf(m) : null;
  $("#replying").hidden = !m;
  $("#reply-preview").replaceChildren(...(m ? [quoteBox(replyTo, "div")] : []));
}
$("#reply-cancel").addEventListener("click", () => { setReply(null); $("#text").focus(); });

/** 元の発言へ移る。まだ読み込んでいなければ、見つかるまでさかのぼる */
function jump(id) {
  const el = $("#list").querySelector(`.msg[data-id="${id}"]`);
  if (!el && !$("#older").hidden && ws) {
    if (jumpTo === null) status("元の発言までさかのぼっています…");
    jumpTo = id;
    send({ t: "history", before: oldestId });
    return;
  }
  if (jumpTo !== null) { jumpTo = null; status(""); }
  if (!el) return;
  el.scrollIntoView({ block: "center" });
  el.classList.remove("flash");
  void el.offsetWidth; // 続けて押しても、もう一度光らせる
  el.classList.add("flash");
}

// ---- 表示 ----

const log = $("#log");
const atBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 80;
const toBottom = () => { log.scrollTop = log.scrollHeight; };

function history(list, d) {
  const stick = atBottom();
  const height = log.scrollHeight, top = log.scrollTop;
  for (const m of list) { settle(m); place(m); }
  if (!historyRead) {
    const first = [...$("#list").querySelectorAll(".msg")].find((el) => Number(el.dataset.id) > d.readId);
    unreadFrom = d.unreadId ?? (first ? Number(first.dataset.id) : null);
    historyRead = true;
  }
  updateReadStates(d.reads ?? []);
  for (const r of d.reactionList ?? []) updateReactions(r.id, r.reactions);
  days();
  oldestId = Math.min(oldestId ?? Infinity, list[0]?.id ?? Infinity);
  if (oldestId === Infinity) oldestId = 0;
  lastId = Math.max(lastId, list.at(-1)?.id ?? 0);
  $("#older").hidden = true;
  if (stick) toBottom();
  else log.scrollTop = top + log.scrollHeight - height;
  if (d.more && list[0]) send({ t: "history", before: list[0].id });
  if (jumpTo !== null) jump(jumpTo);
  sendRead();
}
$("#older").addEventListener("click", (e) => { e.target.hidden = true; });

/** 番号の順になる場所に入れる。表示済みなら何もしない */
function place(m) {
  if (seen.has(m.id)) return false;
  seen.add(m.id);
  if (!m.broken) known.set(m.id, m);
  let next = null;
  for (const el of [...$("#list").querySelectorAll(".msg")].reverse()) {
    if (Number(el.dataset.id) < m.id) break;
    next = el;
  }
  if (next) next.before(render(m)); else $("#list").append(render(m));
  return true;
}

function receive(list) {
  const stick = atBottom();
  let others = 0, mine = false;
  for (const m of list) {
    lastId = Math.max(lastId, m.id);
    settle(m);
    if (!place(m)) continue;
    if (m.mine) mine = true;
    else {
      others++;
      if (!looking()) unreadFrom ??= m.id;
    }
  }
  days();
  if (stick || mine) toBottom();
  if (others && !looking()) { unread += others; title(); }
  sendRead();
}

/** 送信中の仮表示を消す */
function settle(m) {
  const p = m.cid && pending.get(m.cid);
  if (p) { p.el.remove(); pending.delete(m.cid); }
}

function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function bubble(text, reply) {
  const b = node("div", "bubble");
  if (reply) b.append(quoteBox(reply));
  for (const part of linkify(text)) {
    if (!part.href) { b.append(part.text); continue; }
    const a = node("a", "", part.text);
    a.href = part.href; a.target = "_blank"; a.rel = "noopener noreferrer";
    b.append(a);
  }
  return b;
}

const dayText = (at) => new Date(at).toLocaleDateString("ja-JP", { year: "numeric", month: "long", day: "numeric", weekday: "short" });

function meta(m) {
  const at = new Date(m.at);
  const date = `${String(at.getMonth() + 1).padStart(2, "0")}/${String(at.getDate()).padStart(2, "0")}`;
  const time = at.toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
  if (!m.mine) return `${m.name}　${date} ${time}`;
  return `${m.read ? `既読 ${m.read}　` : ""}${date} ${time}`;
}

function updateReadStates(reads) {
  for (const [id, m] of known) {
    if (!m.mine) continue;
    m.read = reads.filter((readId) => readId >= id).length;
    const metaEl = document.querySelector(`.msg[data-id="${id}"] .sub`);
    if (metaEl) metaEl.textContent = meta(m);
    saveMessage(ROOM_ID, m, keyReady).catch(console.error);
  }
}

function updateReads(from, to) {
  for (const [id, m] of known) {
    if (!m.mine || id <= from || id > to) continue;
    m.read = (m.read ?? 0) + 1;
    const metaEl = document.querySelector(`.msg[data-id="${id}"] .sub`);
    if (metaEl) metaEl.textContent = meta(m);
    saveMessage(ROOM_ID, m, keyReady).catch(console.error);
  }
}

function render(m) {
  const el = node("div", `msg${m.mine ? " mine" : ""}`);
  el.dataset.id = m.id;
  el.dataset.day = dayText(m.at);
  const line = node("div", "line");
  if (m.image && m.reply) {
    const box = node("div", "bubble photo-reply");
    box.append(quoteBox(m.reply), photo(m));
    line.append(box);
  } else line.append(m.image ? photo(m) : bubble(m.text, m.reply));
  const acts = node("div", "acts");
  const act = (label, onClick) => {
    const b = node("button", "act", label);
    b.type = "button";
    b.addEventListener("click", onClick);
    acts.append(b);
  };
  if (m.mine) act("削除", () => {
    if (!confirm(`この${m.image ? "画像" : "発言"}を削除しますか？\n全員の画面から消え、元に戻せません。`)) return;
    if (!send({ t: "del", id: m.id })) alert("接続が切れているため、削除できませんでした。つながってから、もう一度試してください。");
  });
  if (!m.broken) {
    act("返信", () => { setReply(m); $("#text").focus(); });
    if (!m.image) line.firstChild.classList.add("copyable");
  }
  line.append(acts);
  el.append(node("span", "sub", meta(m)), line);
  if (!m.broken) el.append(reactionBar(m.id, m.reactions ?? [], m.mine));
  return el;
}

// ---- 長押しでコピー ----

// 指で長押しした時だけ。マウスでは、今までどおり文字を選択してコピーできる。
// タイマーの中からのコピーは iPhone に断られることがあるので、指を離した時（操作として扱われる）にコピーする
const HOLD_MS = 500, HOLD_MOVE = 10;
let press = null; // 押している吹き出し { el, x, y, timer, held }

function release() {
  if (!press) return;
  clearTimeout(press.timer);
  press.el.classList.remove("held");
  press = null;
}
function markHeld() {
  press.held = true;
  press.el.classList.add("held"); // 指を離せばコピーできる合図
}
$("#list").addEventListener("touchstart", (e) => {
  release();
  const el = e.target.closest(".copyable");
  if (!el || e.touches.length !== 1) return;
  const { clientX: x, clientY: y } = e.touches[0];
  press = { el, x, y, held: false, timer: setTimeout(markHeld, HOLD_MS) };
}, { passive: true });
$("#list").addEventListener("touchmove", (e) => {
  const t = e.touches[0];
  if (press && Math.hypot(t.clientX - press.x, t.clientY - press.y) > HOLD_MOVE) release();
}, { passive: true });
$("#list").addEventListener("touchcancel", release); // スクロールが始まった時など
$("#list").addEventListener("touchend", (e) => {
  const p = press;
  release();
  if (!p?.held) return;
  e.preventDefault(); // リンクや引用を押したことにしない
  const m = known.get(Number(p.el.closest(".msg").dataset.id));
  if (m) copy(m.text);
});
// 長押しで出るブラウザのメニューを止める。長押しの長さはスマホの設定で変わるので、こちらが先に来ることもある
$("#list").addEventListener("contextmenu", (e) => {
  if (!e.target.closest(".copyable") || !(press || e.pointerType === "touch")) return;
  e.preventDefault();
  if (press) markHeld();
});

async function copy(value) {
  try {
    await navigator.clipboard.writeText(value);
    toast("コピーしました");
  } catch { alert("コピーできませんでした。もう一度、長押ししてください。"); }
}

let toastTimer = 0;
function toast(message) {
  clearTimeout(toastTimer);
  $("#toast").textContent = message;
  toastTimer = setTimeout(() => { $("#toast").textContent = ""; }, 1500);
}

const EMOJIS = ["👍", "❤️", "😂", "😍", "😱", "😅", "😭"];
function reactionBar(id, reactions, readOnly = false) {
  const bar = node("div", "reactions");
  bar.hidden = readOnly && !reactions.length;
  const react = (emoji) => {
    if (!send({ t: "react", id, emoji })) alert("接続が切れているため、リアクションできませんでした。");
  };
  for (const r of reactions) {
    const b = node(readOnly ? "span" : "button", `reaction${r.mine ? " selected" : ""}`, `${r.emoji} ${r.n}`);
    if (!readOnly) {
      b.type = "button";
      b.addEventListener("click", () => react(r.emoji));
    }
    b.setAttribute("aria-label", `${r.emoji} ${r.n}件`);
    if (!readOnly) b.setAttribute("aria-pressed", r.mine ? "true" : "false");
    bar.append(b);
  }
  if (readOnly) return bar;
  const add = node("button", "reaction add");
  add.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="12" r="8.5"/><path d="M8 10h.01M14 10h.01M8 14c1.8 2 4.2 2 6 0M19 3v6M16 6h6"/></svg>';
  add.type = "button";
  add.title = "リアクションを付ける";
  add.setAttribute("aria-label", "リアクションを付ける");
  const picker = node("div", "reaction-picker");
  picker.hidden = true;
  for (const emoji of EMOJIS) {
    const b = node("button", "reaction", emoji);
    b.type = "button";
    b.setAttribute("aria-label", `${emoji}を付ける`);
    b.addEventListener("click", () => { react(emoji); picker.hidden = true; });
    picker.append(b);
  }
  add.addEventListener("click", () => { picker.hidden = !picker.hidden; });
  bar.append(add, picker);
  return bar;
}

function updateReactions(id, reactions) {
  const m = known.get(id);
  const el = $("#list").querySelector(`.msg[data-id="${id}"]`);
  if (!m || !el || !Array.isArray(reactions)) return;
  m.reactions = reactions;
  el.querySelector(".reactions")?.replaceWith(reactionBar(id, reactions, el.classList.contains("mine")));
  saveMessage(ROOM_ID, m, keyReady).catch(console.error);
}

/** 日付の見出しを付け直す */
function days() {
  $("#list").querySelectorAll(".day, .unread-marker").forEach((d) => d.remove());
  let last = "";
  for (const el of $("#list").querySelectorAll(".msg")) {
    if (el.dataset.day !== last) el.before(node("div", "day", (last = el.dataset.day)));
    if (Number(el.dataset.id) === unreadFrom) el.before(node("div", "unread-marker", "ここから未読"));
  }
}

// ---- 画像の表示 ----

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const images = new Map(); // id -> Promise<blob URL>

function loadImage({ image: id, iv, type, data }) {
  if (!images.has(id)) {
    const encrypted = data ? Promise.resolve(data) : fetch(`${base}/image/${id}`, { headers: auth() })
      .then((r) => { if (!r.ok) throw new Error(); return r.arrayBuffer(); });
    const p = encrypted
      .then(async (bytes) => (await keyReady).openBytes(iv, bytes))
      .then((bytes) => URL.createObjectURL(new Blob([bytes], { type })));
    p.catch(() => images.delete(id));
    images.set(id, p);
  }
  return images.get(id);
}

const visible = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) { visible.unobserve(e.target); e.target.load(); }
}, { root: log, rootMargin: "600px" });

function photo(m) {
  const b = node("button", "photo");
  b.type = "button";
  b.setAttribute("aria-label", "画像を拡大");
  // 読み込む前から場所を取っておき、表示がずれないようにする
  const scale = Math.min(1, 320 / m.w, 320 / m.h);
  b.style.width = `${Math.max(48, Math.round(m.w * scale))}px`;
  b.style.aspectRatio = `${m.w} / ${m.h}`;
  const img = node("img");
  img.alt = "画像";
  b.load = () => loadImage(m).then(
    (url) => { img.src = url; if (!img.isConnected) b.replaceChildren(img); },
    () => { b.textContent = "読み込めません（押すと再試行）"; },
  );
  b.addEventListener("click", () => {
    if (!img.src) return b.load();
    $("#viewer img").src = img.src;
    $("#viewer").showModal();
  });
  visible.observe(b);
  return b;
}
$("#viewer").addEventListener("click", () => $("#viewer").close());
$("#viewer").addEventListener("close", () => $("#viewer img").removeAttribute("src"));

// ---- 送信 ----

const text = $("#text");
function grow() { text.style.height = "auto"; text.style.height = `${text.scrollHeight + 2}px`; }
let typingSent = false, typingAt = 0, typingTimer = 0;
function typingActivity() {
  const now = Date.now();
  if (now - typingAt > 1000) {
    typingSent = send({ t: "typing", typing: true });
    typingAt = now;
  }
  clearTimeout(typingTimer);
  typingTimer = setTimeout(stopTyping, 1600);
}
function stopTyping() {
  clearTimeout(typingTimer);
  if (typingSent) send({ t: "typing", typing: false });
  typingSent = false;
}
text.addEventListener("input", () => { grow(); typingActivity(); });

function waiting(el, cid) {
  const wrap = node("div", "msg mine pending");
  wrap.append(node("span", "sub", "送信中…"), el);
  pending.set(cid, { body: null, el: wrap });
  if (joined) $("#waiting").append(wrap); // ロック中は、PIN を入れた時に出す
  toBottom();
}

let outbox = Promise.resolve(); // 書いた順に送る
$("#compose").addEventListener("submit", (e) => {
  e.preventDefault();
  stopTyping();
  const value = text.value.trim();
  if (!value) return;
  const cid = uuid();
  const name = myName, reply = replyTo ?? undefined;
  waiting(bubble(value, reply), cid);
  setReply(null);
  outbox = outbox.then(async () => {
    const body = await (await keyReady).seal({ name, text: value, reply });
    const p = pending.get(cid);
    if (!p) return; // その間に退室した
    p.body = body;
    send({ t: "send", cid, body }); // 切れている時は、つながってから送る
  }).catch(console.error);
  text.value = ""; grow(); text.focus();
});

// パソコンは Enter で送信、Shift+Enter で改行。スマホは Enter で改行。変換の確定では送らない
const touch = matchMedia("(pointer: coarse)");
text.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !e.isComposing) setReply(null);
  if (e.key !== "Enter" || e.shiftKey || e.isComposing || e.keyCode === 229 || touch.matches) return;
  e.preventDefault();
  $("#compose").requestSubmit();
});

$("#pick").addEventListener("click", () => $("#file").click());
$("#file").addEventListener("change", (e) => { sendImages([...e.target.files]); e.target.value = ""; });
document.addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"));
  if (!joined || !files.length) return;
  e.preventDefault();
  sendImages(files);
});
const chat = $("#chat");
addEventListener("dragover", (e) => { e.preventDefault(); if (joined) chat.classList.add("drop"); });
addEventListener("dragleave", (e) => { if (!e.relatedTarget) chat.classList.remove("drop"); });
addEventListener("drop", (e) => {
  e.preventDefault(); chat.classList.remove("drop");
  if (joined) sendImages([...e.dataTransfer.files].filter((f) => f.type.startsWith("image/")));
});

async function sendImages(files) {
  let reply = replyTo ?? undefined; // 何枚か送る時は、1 枚目にだけ付ける
  if (files.length) setReply(null);
  for (const file of files) {
    const cid = uuid();
    const label = node("div", "bubble", "画像");
    waiting(label, cid);
    try {
      const { blob, w, h } = await shrink(file);
      const key = await keyReady;
      const { iv, data } = await key.sealBytes(await blob.arrayBuffer());
      const body = await key.seal({ name: myName, w, h, type: blob.type, iv, reply });
      reply = undefined;
      // 送る途中で画面が隠れてロックされたら、PIN を入れた後に送り直す（cid が同じなので重複しない）
      let res;
      for (;;) {
        await whenJoined();
        if (!pending.has(cid)) return; // 退室した
        const used = token;
        res = await fetch(`${base}/image?cid=${cid}`, { method: "POST", headers: { ...auth(), "X-Message": body }, body: data })
          .catch((e) => { if (used === token) throw e; return null; });
        if (res && res.status !== 401) break;
        if (used === token) gate(); // 鍵の期限切れなど
      }
      if (!res.ok) throw new Error("画像を送れませんでした。");
    } catch (e) {
      const p = pending.get(cid);
      if (!p) continue;
      pending.delete(cid);
      p.el.querySelector(".sub").textContent = "送れませんでした";
      label.textContent = e.message === "Failed to fetch" || !e.message ? "画像を送れませんでした。" : e.message;
    }
  }
}

/** 描き直して小さくする。撮影場所などの情報もここで落ちる。動く GIF だけはそのまま送る */
async function shrink(file) {
  let bmp;
  try { bmp = await createImageBitmap(file); } catch { throw new Error("この形式の画像は開けません。"); }
  if (file.type === "image/gif") {
    if (file.size > MAX_IMAGE) throw new Error("GIF は 1.9MB までです。");
    return { blob: file, w: bmp.width, h: bmp.height };
  }
  const canvas = document.createElement("canvas");
  for (const max of [2048, 1600, 1200, 800]) {
    const s = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const w = (canvas.width = Math.max(1, Math.round(bmp.width * s)));
    const h = (canvas.height = Math.max(1, Math.round(bmp.height * s)));
    const c = canvas.getContext("2d");
    const encode = (type, q) => new Promise((ok) => canvas.toBlob(ok, type, q));
    c.drawImage(bmp, 0, 0, w, h);
    if (file.type === "image/png") {
      const png = await encode("image/png");
      if (png && png.size <= MAX_IMAGE) return { blob: png, w, h };
    }
    // JPEG は透明を持てないので、白の上に描き直す
    c.fillStyle = "#fff"; c.fillRect(0, 0, w, h); c.drawImage(bmp, 0, 0, w, h);
    for (const q of [0.88, 0.75]) {
      const jpg = await encode("image/jpeg", q);
      if (jpg && jpg.size <= MAX_IMAGE) return { blob: jpg, w, h };
    }
  }
  throw new Error("画像が大きすぎます。");
}

// ---- 通知（プッシュ。ページを閉じていても届く） ----

const looking = () => !document.hidden && document.hasFocus();
const supported = "Notification" in window && "serviceWorker" in navigator && "PushManager" in window;
let notifyOn = supported && Notification.permission === "granted" && store.get(NOTIFY_KEY) === "on";

// Service Worker を部屋ごとに分けて登録する。通知に中身がなくても、どの部屋のものか分かる
const SCOPE = `/r/${ROOM_ID}`;
async function registration() {
  if (!supported) return null;
  const all = await navigator.serviceWorker.getRegistrations();
  return all.find((r) => new URL(r.scope).pathname === SCOPE) ?? null;
}

async function activeWorker() {
  for (const r of await navigator.serviceWorker.getRegistrations()) {
    if (new URL(r.scope).pathname === "/") await r.unregister(); // 前の版のもの
  }
  const reg = await navigator.serviceWorker.register("/sw.js", { scope: SCOPE });
  const worker = reg.active ?? reg.waiting ?? reg.installing;
  if (worker.state !== "activated") await new Promise((ok, ng) => {
    worker.addEventListener("statechange", () => {
      if (worker.state === "activated") ok();
      if (worker.state === "redundant") ng(new Error("Service Worker を準備できない"));
    });
  });
  return reg;
}

/** 通知に出す部屋の名前。Service Worker からも読める場所に置く */
const saveRoomName = async (name) => (await caches.open("rooms")).put(`${SCOPE}/name`, new Response(name));
const removeRoomName = async () => (await caches.open("rooms")).delete(`${SCOPE}/name`);

const pushApi = async (method, endpoint) => {
  const r = await fetch(`${base}/push`, { method, headers: { ...auth(), "Content-Type": "application/json" }, body: JSON.stringify({ endpoint }) });
  if (!r.ok) throw new Error(`通知の登録 ${r.status}`);
};

async function subscribe() {
  const name = $("#chat h1").textContent;
  if (name) await saveRoomName(name);
  const reg = await activeWorker();
  const sub = await reg.pushManager.getSubscription() ??
    await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromBase64(pushKey) });
  // 待っている間に隠れてロックされたり、オフにされたりしたら、ここでは登録しない（次の入室で登録する）
  if (joined && notifyOn) await pushApi("POST", sub.endpoint);
}

async function unsubscribe() {
  await removeRoomName();
  const reg = await registration();
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) return;
  if (joined) await pushApi("DELETE", sub.endpoint).catch(() => {});
  await sub.unsubscribe(); // サーバーに届かなくても、これで通知は来なくなる
}

$("#notify").checked = notifyOn;
$("#notify").addEventListener("change", async (e) => {
  const input = e.target;
  const set = (on) => { notifyOn = input.checked = on; store.set(NOTIFY_KEY, on ? "on" : "off"); };
  if (!input.checked) {
    set(false);
    closeNotices();
    return unsubscribe().catch(console.error);
  }
  if (!supported) { set(false); return alert(ios && !installed()
    ? "iPhone では、ホーム画面に追加したアプリの中でだけ通知を使えます。\n共有ボタン →「ホーム画面に追加」で追加し、そのアプリから開いてください。"
    : "このブラウザでは通知を使えません。"); }
  if (Notification.permission !== "granted" && (await Notification.requestPermission()) !== "granted") {
    set(false);
    return alert(installed() ? "通知が許可されていません。\nスマホの設定で talkrr の通知をオンにして、アプリを開き直してください。" : "このサイトの通知が許可されていません。\nアドレスバーの左のアイコン →「権限」→「通知」をオンにして、ページを読み込み直してください。");
  }
  set(true);
  input.disabled = true;
  try { await subscribe(); } catch (err) {
    console.error(err);
    if (joined) { set(false); alert("通知を登録できませんでした。もう一度試してください。"); }
  }
  input.disabled = false;
});

function closeNotices() {
  registration().then((r) => r?.getNotifications()).then((list) => list?.forEach((n) => n.close()), () => {});
}
function title() { document.title = !token ? GATE_TITLE : unread ? `(${unread}) talkrr` : "talkrr"; }
function seenAll() {
  if (!looking()) return;
  if (unread) { unread = 0; title(); }
  sendRead();
  closeNotices();
  reconnectNow();
}
addEventListener("focus", seenAll);
document.addEventListener("visibilitychange", seenAll);
