import { keyFromHash, newKey, openKey } from "/crypto.js";
import { qrcode } from "/qrcode.js";

const $ = (s) => document.querySelector(s);
const ERRORS = {
  bad: "パスワードが違います。",
  locked: "失敗が続いたため止めています。15 分ほど待ってください。",
  unset: "サーバーに ADMIN_PASSWORD が設定されていません。",
  pin: "PIN は数字 4 桁で入力してください。",
  ai_pin: "0000 と 9999 は予約済みです。別の PIN を入力してください。",
  pin_used: "この PIN は別の部屋で使われています。別の PIN を入力してください。",
};

// 暗号の鍵はサーバーに置かず、チャットを作ったこのブラウザだけに保存する
const memory = new Map(); // 保存できないブラウザでも、閉じるまでは URL を出せるようにする
const keys = {
  get(id) { try { return localStorage.getItem(`key:${id}`) ?? memory.get(id); } catch { return memory.get(id); } },
  set(id, key) {
    memory.set(id, key);
    try { localStorage.setItem(`key:${id}`, key); } catch { alert("このブラウザには鍵を保存できません。ページを閉じる前に、必ず URL を控えてください。"); }
  },
  remove(id) { memory.delete(id); try { localStorage.removeItem(`key:${id}`); localStorage.removeItem(`room:${id}`); } catch { /* 保存していない */ } },
};

async function api(path, method = "GET", body) {
  let res, data;
  try {
    res = await fetch(`/api/admin/${path}`, {
      method, body: body && JSON.stringify(body), headers: body ? { "Content-Type": "application/json" } : {},
    });
    data = await res.json();
  } catch { throw new Error("通信できませんでした。もう一度試してください。"); }
  if (data.error === "auth") { show(false); throw new Error("ログインし直してください。"); }
  if (!res.ok) throw new Error(ERRORS[data.error] ?? "うまくいきませんでした。");
  return data;
}

function show(loggedIn) {
  $("#gate").hidden = loggedIn;
  $("#admin").hidden = !loggedIn;
  if (!loggedIn) { qr.close(); $("#rooms").replaceChildren(); $("#login input").focus(); }
}

function button(label, onClick, className = "") {
  const b = document.createElement("button");
  b.type = "button"; b.textContent = label; b.className = className;
  b.addEventListener("click", async () => {
    try { await onClick(b); } catch (e) { alert(e.message); }
  });
  return b;
}

async function load() {
  const { rooms } = await api("rooms");
  show(true);
  $("#empty").hidden = rooms.length > 0;
  $("#rooms").replaceChildren(...rooms.map((r) => {
    const li = document.createElement("li");
    const key = keys.get(r.id);
    // インストールしたアプリの部屋の一覧で使う
    if (key) try { localStorage.setItem(`room:${r.id}`, r.name); } catch { /* 保存できなくても使える */ }
    const url = `${location.origin}/r/${r.id}#${key}`;
    const head = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = r.name;
    const date = document.createElement("span");
    date.className = "sub"; date.textContent = `　${new Date(r.createdAt).toLocaleString("ja-JP", { dateStyle: "medium", timeStyle: "short" })}`;
    head.append(name, date);
    const link = document.createElement(key ? "a" : "p");
    if (key) { link.href = url; link.textContent = url; link.target = "_blank"; link.rel = "noopener noreferrer"; }
    else { link.className = "sub"; link.textContent = "鍵がこのブラウザにないため、URL を表示できません。控えてある URL を登録すると表示できます。"; }
    const row = document.createElement("div");
    row.className = "row";
    if (key) row.append(
      button("URL をコピー", async (b) => {
        await navigator.clipboard.writeText(url);
        b.textContent = "コピーしました";
        setTimeout(() => (b.textContent = "URL をコピー"), 1500);
      }),
      button("QR コード", () => showQr(r.name, url)),
    );
    else row.append(button("URL を登録", async () => {
      const text = prompt(`「${r.name}」の URL を、# より後ろも含めて貼り付けてください。`)?.trim();
      if (!text) return;
      const [path, hash = ""] = text.split("#");
      const found = keyFromHash(hash);
      if (!path.endsWith(`/r/${r.id}`) || !found) throw new Error("このチャットの URL ではないか、途中で切れています。");
      const { ok } = await api(`rooms/${r.id}/check`, "POST", { check: (await openKey(found)).check });
      if (!ok) throw new Error("鍵が違います。URL が途中で変わっていないか確かめてください。");
      keys.set(r.id, found);
      await load();
    }));
    row.append(
      button("PIN を変更", async () => {
        const pin = prompt(`「${r.name}」の新しい PIN（数字 4 桁）\n入室中の人も、新しい PIN の入力が必要になります。`);
        if (pin === null) return;
        await api(`rooms/${r.id}`, "PATCH", { pin: pin.trim() });
        alert("PIN を変更しました。");
      }),
      button("削除", async () => {
        if (!confirm(`「${r.name}」を削除しますか？\n発言と画像はすべて消え、元に戻せません。`)) return;
        await api(`rooms/${r.id}`, "DELETE");
        keys.remove(r.id);
        await load();
      }, "danger"),
    );
    li.append(head, link, row);
    return li;
  }));
}

// ---- QR コード（URL を外に出さないよう、ブラウザの中だけで作る） ----

const qr = $("#qr"), canvas = $("#qr canvas");
let qrFile = null;

async function showQr(name, url) {
  const code = qrcode(0, "M");
  code.addData(url);
  code.make();
  // 読み取りには、まわりに 4 マス分の余白が要る
  const n = code.getModuleCount(), cell = 12, margin = 4;
  canvas.width = canvas.height = (n + margin * 2) * cell;
  const c = canvas.getContext("2d");
  c.fillStyle = "#fff"; c.fillRect(0, 0, canvas.width, canvas.height);
  c.fillStyle = "#000";
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    if (code.isDark(y, x)) c.fillRect((x + margin) * cell, (y + margin) * cell, cell, cell);
  }
  $("#qr-name").textContent = name;
  const blob = await new Promise((ok) => canvas.toBlob(ok, "image/png"));
  qrFile = new File([blob], "chat-qr.png", { type: "image/png" });
  $("#qr-share").hidden = !navigator.canShare?.({ files: [qrFile] });
  qr.showModal();
}

$("#qr-share").addEventListener("click", async () => {
  try { await navigator.share({ files: [qrFile] }); } catch (e) {
    if (e.name !== "AbortError") alert("共有できませんでした。「画像を保存」を使ってください。");
  }
});
$("#qr-save").addEventListener("click", () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(qrFile); a.download = qrFile.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
});
$("#qr-close").addEventListener("click", () => qr.close());
qr.addEventListener("click", (e) => { if (e.target === qr) qr.close(); });

function onSubmit(form, errorEl, fn) {
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const submit = form.querySelector("button");
    errorEl.textContent = ""; submit.disabled = true;
    try { await fn(Object.fromEntries(new FormData(form))); form.reset(); } catch (err) { errorEl.textContent = err.message; }
    submit.disabled = false;
  });
}

onSubmit($("#login"), $("#login .error"), async (v) => { await api("login", "POST", v); await load(); });
onSubmit($("#create"), $("#admin .error"), async (v) => {
  const key = newKey();
  const { id } = await api("rooms", "POST", { ...v, check: (await openKey(key)).check });
  keys.set(id, key);
  await load();
});
$("#logout").addEventListener("click", async () => { await api("logout", "POST").catch(() => {}); show(false); });
load().catch(() => show(false));
