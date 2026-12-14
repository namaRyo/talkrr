// 部屋ごとに、その部屋の URL を範囲（scope）にして登録する。通知がオンの部屋だけで使う。
const room = new URL(self.registration.scope).pathname;

async function pages() {
  const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return all.filter((p) => new URL(p.url).pathname === room);
}

self.addEventListener("install", () => self.skipWaiting());

// 合図には中身がない。部屋の名前は、通知をオンにした時に端末へ保存したもの（room.js の saveRoomName）を使う
self.addEventListener("push", (event) => {
  event.waitUntil((async () => {
    if ((await pages()).some((p) => p.focused && p.visibilityState === "visible")) return;
    const name = await caches.match(`${room}/name`).then((r) => r?.text(), () => "");
    await self.registration.showNotification(name ? `talkrr ${name}` : "talkrr", {
      tag: room, renotify: true,
      icon: "/icon-192.png",
      badge: "/badge-96.png", // Android の小さい印。形だけが使われ、色はスマホが付ける
    });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const [page] = await pages();
    if (page) await page.focus();
    else await self.clients.openWindow(room); // 鍵はブラウザに保存してあるので、# はなくてよい
  })());
});
