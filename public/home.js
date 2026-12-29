// インストールしたアプリの入口。保存済みの鍵と PIN が一致する部屋へ進む
import { knownRooms } from "/app.js";
import { openKey } from "/crypto.js";
import { burnAll } from "/burn.js";
import { setupAddRoom } from "/add-room.js";
import { protectPin } from "/pin.js";

const $ = (s) => document.querySelector(s);
setupAddRoom($(".gate"));
const rooms = knownRooms();
if (rooms.length === 1) location.replace(`/r/${rooms[0].id}`);
else if (!rooms.length) $("#none").hidden = false;
else {
  addEventListener("pageshow", (e) => { if (e.persisted) location.reload(); });
  document.title = "ENTER PIN";
  $("#join").hidden = false;
  const entries = Promise.all(rooms.map(async ({ id }) => ({
    id, check: (await openKey(localStorage.getItem(`key:${id}`))).check,
  })));
  const pinInput = $("#pin"), error = $("#join .error");
  protectPin(pinInput);
  let joining = false, holding = 0;

  function typed(e) {
    if (e.isComposing) return;
    pinInput.value = pinInput.value.normalize("NFKC").replace(/\D/g, "").slice(0, 4);
    if (pinInput.value.length === 4) $("#join").requestSubmit();
  }
  pinInput.addEventListener("input", typed);
  pinInput.addEventListener("compositionend", typed);

  function hold(seconds) {
    const until = Date.now() + seconds * 1000;
    const tick = () => {
      const left = Math.ceil((until - Date.now()) / 1000);
      if (left > 0) { error.textContent = `TRY AGAIN IN ${left}`; return; }
      clearInterval(holding); holding = 0;
      pinInput.disabled = false;
      error.textContent = "";
      pinInput.focus();
    };
    pinInput.disabled = true;
    clearInterval(holding);
    holding = setInterval(tick, 250);
    tick();
  }

  $("#join").addEventListener("submit", async (e) => {
    e.preventDefault();
    const pin = pinInput.value;
    let burnEnabled = false;
    try { burnEnabled = localStorage.getItem("burn:enabled") === "on"; } catch { /* 保存できない時はオフ */ }
    if (pin === "9999" && burnEnabled) { await burnAll(); return; }
    if (joining || holding || !/^\d{4}$/.test(pin)) return;
    joining = true;
    error.textContent = "";
    try {
      const res = await fetch("/api/enter", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pin, rooms: await entries }),
      });
      const data = await res.json();
      if (res.ok && rooms.some((r) => r.id === data.id)) {
        // 入室先で同じ PIN をもう一度入力させない。一度だけの引き継ぎ
        try { sessionStorage.setItem("entry", JSON.stringify({ id: data.id, pin })); } catch { /* 入室先でもう一度入力する */ }
        location.assign(`/r/${data.id}`);
        return;
      }
      if (data.error === "wait") hold(data.seconds);
      else error.textContent = data.error === "locked" ? "TRY AGAIN LATER" : "INCORRECT PIN";
    } catch { error.textContent = "CONNECTION ERROR"; }
    pinInput.value = "";
    joining = false;
    if (!holding) pinInput.focus();
  });
}
