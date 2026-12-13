import { linkify } from "/linkify.js";

const $ = (s) => document.querySelector(s);
const base = `/api/r/${location.pathname.split("/")[2]}`;
const MAX_IMAGE = 1_900_000;
const uuid = () => crypto.randomUUID();
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* 保存できなくても使える */ } },
};

// PIN と入室の鍵はメモリだけに置く。開き直すと消えるので、毎回 PIN が要る
let token = null;
let ws = null;
let lastId = 0;
let oldestId = null;
let retry = 0;
let retryTimer = 0;
let unread = 0;
const pending = new Map(); // cid -> { text, el }
const seen = new Set();

// ---- 入室 ----

const device = store.get("device") ?? uuid();
store.set("device", device);
let myName = "";
// 別のチャットの名前をうっかり使わないよう、チャットごとに保存し、初めてのチャットでは空欄にする
const NAME_KEY = `name:${location.pathname.split("/")[2]}`;
const savedName = store.get(NAME_KEY) ?? "";

/** 名前はブラウザに保存し、次からは入力済みにする */
function setName(name) {
  myName = name;
  store.set(NAME_KEY, name);
  $("#join [name=name]").value = name;
  $("#rename").textContent = name;
  $("#rename").setAttribute("aria-label", `名前を変更（今は ${name}）`);
}
$("#join [name=name]").value = savedName;
$(savedName ? "#join [name=pin]" : "#join [name=name]").focus();

$("#rename").addEventListener("click", () => {
  const name = prompt("このチャットでの名前（20 文字まで）\nこれからの発言に付きます。", myName)?.trim().slice(0, 20);
  if (!name || name === myName) return;
  setName(name);
  send({ t: "name", name }); // 切れている時は、つながった時に送る
});

$("#join").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const error = form.querySelector(".error");
  const submit = form.querySelector("button");
  const name = form.elements.name.value.trim();
  error.textContent = "";
  if (!name) { error.textContent = "名前を入力してください。"; return form.elements.name.focus(); }
  submit.disabled = true;
  try {
    const res = await fetch(`${base}/join`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin: form.elements.pin.value, name, device }),
    });
    const data = await res.json();
    if (res.ok) {
      setName(name);
      token = data.token;
      $("#chat h1").textContent = data.room;
      $("#gate").hidden = true; $("#chat").hidden = false;
      $("#text").focus();
      connect();
    } else if (data.error === "wait") {
      hold(data.seconds);
    } else {
      error.textContent = {
        locked: "PIN の間違いが続いたため、入室を止めています。1 時間ほど待ってください。",
        gone: "このチャットはありません。",
      }[data.error] ?? "PIN が違います。";
    }
  } catch { error.textContent = "通信できませんでした。もう一度試してください。"; }
  form.elements.pin.value = "";
  if (holding) return;
  submit.disabled = false;
  if (!token) form.elements.pin.focus();
});

/** PIN を続けて間違えた時に、残り秒数を出して入力を止める（サーバー側でも止めている） */
let holding = 0;
function hold(seconds) {
  const form = $("#join"), pin = form.elements.pin, submit = form.querySelector("button");
  const until = Date.now() + seconds * 1000;
  const tick = () => {
    const left = Math.ceil((until - Date.now()) / 1000);
    if (left > 0) {
      form.querySelector(".error").textContent = `PIN を 3 回続けて間違えました。あと ${left} 秒お待ちください。`;
      return;
    }
    clearInterval(holding); holding = 0;
    pin.disabled = submit.disabled = false;
    form.querySelector(".error").textContent = "";
    pin.focus();
  };
  pin.disabled = submit.disabled = true;
  clearInterval(holding);
  holding = setInterval(tick, 250);
  tick();
}

/** 入室の画面に戻す。表示中の発言も消す */
function kick(message) {
  token = null; lastId = 0; oldestId = null; unread = 0;
  clearTimeout(retryTimer);
  seen.clear(); pending.clear(); closeNotices(); title();
  for (const url of images.values()) url.then(URL.revokeObjectURL, () => {});
  images.clear();
  $("#list").replaceChildren(); $("#waiting").replaceChildren();
  $("#viewer").close();
  $("#chat").hidden = true; $("#gate").hidden = false;
  $("#join .error").textContent = message;
  $("#join [name=pin]").focus();
}

// 「戻る」で復元されたページは、PIN を入れずに中身が見えてしまうので読み直す
addEventListener("pageshow", (e) => { if (e.persisted) location.reload(); });
addEventListener("pagehide", () => {
  closeNotices();
  if (token) fetch(`${base}/leave`, { method: "POST", headers: auth(), keepalive: true }).catch(() => {});
});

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
    if (code === 4401) return kick("もう一度 PIN を入力してください。");
    if (code === 4404) return kick("このチャットは削除されました。");
    status("接続が切れました。つなぎ直しています…");
    retryTimer = setTimeout(connect, Math.min(30_000, 1000 * 2 ** retry++));
  }
  socket.onclose = (e) => drop(e.code);
  socket.onopen = () => {
    retry = 0; status("");
    send({ t: "name", name: myName });
    if (oldestId === null) send({ t: "history" });
    else send({ t: "sync", after: lastId });
    for (const [cid, p] of pending) if (p.text !== undefined) send({ t: "send", cid, text: p.text });
  };
  socket.onmessage = (e) => {
    alive = true;
    if (e.data === "pong" || ws !== socket) return;
    const d = JSON.parse(e.data);
    if (d.t === "bye") return drop(d.code);
    if (d.t === "msg") receive([d.m]);
    if (d.t === "sync") {
      receive(d.list);
      if (d.more) send({ t: "sync", after: d.list.at(-1).id });
    }
    if (d.t === "history") history(d);
  };
}
const send = (o) => ws?.readyState === 1 && ws.send(JSON.stringify(o));
function reconnectNow() { if (token && !ws) { retry = 0; connect(); } }
addEventListener("online", reconnectNow);

function status(text) {
  $("#status").textContent = text;
  $("#status").hidden = !text;
}

// ---- 表示 ----

const log = $("#log");
const atBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 80;
const toBottom = () => { log.scrollTop = log.scrollHeight; };

function history({ list, more }) {
  const first = oldestId === null;
  const fresh = list.filter((m) => !seen.has(m.id));
  const height = log.scrollHeight, top = log.scrollTop;
  for (const m of fresh) { seen.add(m.id); settle(m); }
  $("#list").prepend(...fresh.map(render));
  days();
  oldestId = list[0]?.id ?? oldestId ?? 0;
  lastId = Math.max(lastId, list.at(-1)?.id ?? 0);
  $("#older").hidden = !more;
  $("#older").disabled = false;
  if (first) toBottom();
  else log.scrollTop = top + log.scrollHeight - height;
}
$("#older").addEventListener("click", (e) => {
  if (send({ t: "history", before: oldestId }) !== false && ws) e.target.disabled = true;
});

function receive(list) {
  const stick = atBottom();
  let others = 0, mine = false;
  for (const m of list) {
    lastId = Math.max(lastId, m.id);
    settle(m);
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    // 送り直しの返事などで順番が前後しても、番号の順に並べる
    const next = [...$("#list").querySelectorAll(".msg")].reverse().findLast((el) => Number(el.dataset.id) > m.id);
    if (next) next.before(render(m)); else $("#list").append(render(m));
    if (m.mine) mine = true; else others++;
  }
  days();
  if (stick || mine) toBottom();
  if (others && !looking()) { unread += others; title(); notice(); }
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

function bubble(text) {
  const b = node("div", "bubble");
  for (const part of linkify(text)) {
    if (!part.href) { b.append(part.text); continue; }
    const a = node("a", "", part.text);
    a.href = part.href; a.target = "_blank"; a.rel = "noopener noreferrer";
    b.append(a);
  }
  return b;
}

const dayText = (at) => new Date(at).toLocaleDateString("ja-JP", { year: "numeric", month: "long", day: "numeric", weekday: "short" });

function render(m) {
  const el = node("div", `msg${m.mine ? " mine" : ""}`);
  el.dataset.id = m.id;
  el.dataset.day = dayText(m.at);
  const time = new Date(m.at).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
  el.append(node("span", "sub", m.mine ? time : `${m.name}　${time}`), m.image ? photo(m) : bubble(m.text));
  return el;
}

/** 日付の見出しを付け直す */
function days() {
  $("#list").querySelectorAll(".day").forEach((d) => d.remove());
  let last = "";
  for (const el of $("#list").querySelectorAll(".msg")) {
    if (el.dataset.day !== last) el.before(node("div", "day", (last = el.dataset.day)));
  }
}

// ---- 画像の表示 ----

const images = new Map(); // id -> Promise<blob URL>

function loadImage(id) {
  if (!images.has(id)) {
    const p = fetch(`${base}/image/${id}`, { headers: auth() })
      .then((r) => { if (!r.ok) throw new Error(); return r.blob(); })
      .then(URL.createObjectURL);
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
  b.load = () => loadImage(m.image).then(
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
text.addEventListener("input", grow);

function waiting(el, cid, value) {
  const wrap = node("div", "msg mine pending");
  wrap.append(node("span", "sub", "送信中…"), el);
  pending.set(cid, { text: value, el: wrap });
  $("#waiting").append(wrap);
  toBottom();
}

$("#compose").addEventListener("submit", (e) => {
  e.preventDefault();
  const value = text.value.trim();
  if (!value) return;
  const cid = uuid();
  waiting(bubble(value), cid, value);
  send({ t: "send", cid, text: value }); // 切れている時は、つながってから送る
  text.value = ""; grow(); text.focus();
});

// パソコンは Enter で送信、Shift+Enter で改行。スマホは Enter で改行。変換の確定では送らない
const touch = matchMedia("(pointer: coarse)");
text.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.shiftKey || e.isComposing || e.keyCode === 229 || touch.matches) return;
  e.preventDefault();
  $("#compose").requestSubmit();
});

$("#pick").addEventListener("click", () => $("#file").click());
$("#file").addEventListener("change", (e) => { sendImages([...e.target.files]); e.target.value = ""; });
document.addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"));
  if (!token || !files.length) return;
  e.preventDefault();
  sendImages(files);
});
const chat = $("#chat");
addEventListener("dragover", (e) => { e.preventDefault(); if (token) chat.classList.add("drop"); });
addEventListener("dragleave", (e) => { if (!e.relatedTarget) chat.classList.remove("drop"); });
addEventListener("drop", (e) => {
  e.preventDefault(); chat.classList.remove("drop");
  if (token) sendImages([...e.dataTransfer.files].filter((f) => f.type.startsWith("image/")));
});

async function sendImages(files) {
  for (const file of files) {
    const cid = uuid();
    const label = node("div", "bubble", "画像");
    waiting(label, cid);
    try {
      const { blob, w, h } = await shrink(file);
      const res = await fetch(`${base}/image?cid=${cid}&w=${w}&h=${h}`, { method: "POST", headers: auth(), body: blob });
      if (res.status === 401) return kick("もう一度 PIN を入力してください。");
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

// ---- 通知（ページを開いている間だけ） ----

const looking = () => !document.hidden && document.hasFocus();
const supported = "Notification" in window;
let notifyOn = supported && Notification.permission === "granted" && store.get("notify") === "on";
let worker = null;
let open = [];
if (supported && "serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready).then((r) => (worker = r), () => {});
}

function showNotify() {
  $("#notify").textContent = `通知 ${notifyOn ? "オン" : "オフ"}`;
  $("#notify").setAttribute("aria-pressed", String(notifyOn));
}
$("#notify").addEventListener("click", async () => {
  if (!supported) return alert("このブラウザでは通知を使えません。");
  if (!notifyOn && Notification.permission !== "granted" && (await Notification.requestPermission()) !== "granted") {
    return alert("ブラウザの設定で、このサイトの通知が許可されていません。");
  }
  notifyOn = !notifyOn;
  store.set("notify", notifyOn ? "on" : "off");
  if (!notifyOn) closeNotices();
  showNotify();
});
showNotify();

/** 画面をのぞかれても困らないように、発言の中身や名前は出さない */
async function notice() {
  if (!notifyOn) return;
  const options = { body: "新しいメッセージがあります", tag: location.pathname, renotify: true, data: location.pathname };
  try {
    const n = new Notification("チャット", options);
    n.onclick = () => { window.focus(); n.close(); };
    open.push(n);
  } catch { await worker?.showNotification("チャット", options).catch(() => {}); }
}
function closeNotices() {
  for (const n of open) n.close();
  open = [];
  worker?.getNotifications({ tag: location.pathname }).then((list) => list.forEach((n) => n.close()), () => {});
}
function title() { document.title = unread ? `(${unread}) チャット` : "チャット"; }
function seenAll() {
  if (!looking()) return;
  if (unread) { unread = 0; title(); closeNotices(); }
  reconnectNow();
}
addEventListener("focus", seenAll);
document.addEventListener("visibilitychange", seenAll);
