import { keyFromHash } from "./crypto.js";

export function parseRoomUrl(text, origin = location.origin) {
  try {
    const url = new URL(text.trim(), origin);
    const key = keyFromHash(url.hash);
    if (url.origin !== origin || !/^\/r\/[\w-]{22}$/.test(url.pathname) || !key) return null;
    return { id: url.pathname.split("/")[2], url: `${url.pathname}#${key}` };
  } catch { return null; }
}

let library;
function loadLibrary() {
  if (window.jsQR) return Promise.resolve();
  if (!library) library = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "/jsqr.js";
    script.onload = resolve;
    script.onerror = reject;
    document.head.append(script);
  });
  return library;
}

export function setupAddRoom(gate) {
  const button = document.createElement("button");
  button.id = "add-room-button";
  button.type = "button";
  button.textContent = "+";
  button.title = "ルームを追加";
  button.setAttribute("aria-label", "ルームを追加");
  gate.append(button);

  const dialog = document.createElement("dialog");
  dialog.id = "add-room";
  dialog.setAttribute("aria-labelledby", "add-room-title");
  dialog.innerHTML = `
    <h1 id="add-room-title">ルームを追加</h1>
    <div id="scanner" hidden><video muted playsinline></video></div>
    <p id="camera-status" class="sub"></p>
    <p id="camera-error" class="error" role="alert"></p>
    <div class="add-room-sources">
      <button id="camera-retry" type="button" hidden>カメラを再試行</button>
      <button id="image-pick" type="button">保存したQR画像</button>
      <input id="image-file" type="file" accept="image/*" hidden>
    </div>
    <form id="add-room-form" autocomplete="off" novalidate>
      <label>招待URL<input id="add-url" type="text" inputmode="url" autocapitalize="off" spellcheck="false" placeholder="QRコードを読み取るか、URLを貼り付け"></label>
      <label>PIN<input id="add-pin" class="pin" type="text" inputmode="numeric" maxlength="4" autocomplete="off"></label>
      <p id="add-error" class="error" role="alert"></p>
      <button class="primary">追加して入室</button>
    </form>
    <button id="add-close" type="button">閉じる</button>`;
  document.body.append(dialog);

  const $ = (s) => dialog.querySelector(s);
  const video = $("#scanner video"), canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  let stream = null, animation = 0;

  function stopCamera() {
    cancelAnimationFrame(animation);
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
    video.srcObject = null;
    $("#scanner").hidden = true;
  }

  function found(parsed) {
    stopCamera();
    $("#add-url").value = parsed.url;
    $("#add-error").textContent = "";
    $("#camera-error").textContent = "";
    $("#camera-status").textContent = "QRコードを読み取りました。";
    $("#camera-retry").hidden = true;
    $("#add-pin").focus();
  }

  function decode(width, height) {
    const image = context.getImageData(0, 0, width, height);
    return window.jsQR(image.data, width, height, { inversionAttempts: "dontInvert" });
  }

  function scan() {
    if (!stream || !dialog.open) return;
    if (video.readyState >= 2 && video.videoWidth) {
      const scale = Math.min(1, 640 / video.videoWidth);
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const code = decode(canvas.width, canvas.height);
      if (code?.data) {
        const parsed = parseRoomUrl(code.data);
        if (parsed) { found(parsed); return; }
        $("#camera-error").textContent = "このQRコードは talkrr の招待URLではありません。";
      }
    }
    animation = requestAnimationFrame(scan);
  }

  async function startCamera() {
    if (stream || !dialog.open) return;
    stopCamera();
    $("#camera-error").textContent = "";
    $("#camera-status").textContent = "カメラを起動しています…";
    $("#camera-retry").hidden = true;
    try {
      await loadLibrary();
      if (!dialog.open) return;
      const media = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
      if (!dialog.open) { media.getTracks().forEach((track) => track.stop()); return; }
      stream = media;
      video.srcObject = media;
      await video.play();
      $("#scanner").hidden = false;
      $("#camera-status").textContent = "QRコードをカメラに写してください。";
      animation = requestAnimationFrame(scan);
    } catch (error) {
      stopCamera();
      $("#camera-status").textContent = "";
      $("#camera-retry").hidden = false;
      $("#camera-error").textContent = error.name === "NotAllowedError"
        ? "カメラの使用が許可されていません。設定で許可するか、保存画像・URLを使ってください。"
        : "カメラを起動できません。保存画像・URLを使ってください。";
      library = null;
    }
  }

  async function readImage(file) {
    if (!file) return;
    stopCamera();
    $("#camera-error").textContent = "";
    $("#camera-status").textContent = "画像を読み取っています…";
    try {
      await loadLibrary();
      const bitmap = await createImageBitmap(file);
      const scale = Math.min(1, 1200 / Math.max(bitmap.width, bitmap.height));
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      bitmap.close();
      const code = decode(canvas.width, canvas.height);
      const parsed = code?.data ? parseRoomUrl(code.data) : null;
      if (!parsed) throw new Error("no_qr");
      found(parsed);
    } catch {
      $("#camera-status").textContent = "";
      $("#camera-retry").hidden = false;
      $("#camera-error").textContent = "画像から招待QRコードを読み取れませんでした。鮮明な画像を選んでください。";
      library = null;
    }
  }

  button.addEventListener("click", () => {
    dialog.showModal();
    $("#add-room-form").reset();
    $("#add-error").textContent = "";
    startCamera();
  });
  $("#add-close").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", stopCamera);
  dialog.addEventListener("click", (e) => { if (e.target === dialog) dialog.close(); });
  $("#camera-retry").addEventListener("click", startCamera);
  $("#image-pick").addEventListener("click", () => {
    stopCamera();
    $("#camera-status").textContent = "";
    $("#camera-retry").hidden = false;
    $("#image-file").click();
  });
  $("#image-file").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    await readImage(file);
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && dialog.open) {
      stopCamera();
      $("#camera-status").textContent = "";
      $("#camera-retry").hidden = false;
    }
  });

  $("#add-pin").addEventListener("input", (e) => {
    e.target.value = e.target.value.normalize("NFKC").replace(/\D/g, "").slice(0, 4);
  });
  $("#add-room-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const parsed = parseRoomUrl($("#add-url").value);
    const pin = $("#add-pin").value;
    if (!parsed) { $("#add-error").textContent = "このアプリの正しい招待URLを入力してください。"; return; }
    if (!/^\d{4}$/.test(pin)) { $("#add-error").textContent = "PIN は数字 4 桁で入力してください。"; return; }
    stopCamera();
    try { sessionStorage.setItem("entry", JSON.stringify({ id: parsed.id, pin })); } catch { /* 入室先でもう一度入力する */ }
    location.assign(parsed.url);
  });
}
