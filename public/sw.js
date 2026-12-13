// Android の Chrome は、Service Worker を通さないと通知を出せない。
// プッシュ通知は使わないので、ページを閉じれば通知は来ない。キャッシュもしない。
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: "window" });
    const page = pages.find((p) => new URL(p.url).pathname === event.notification.data);
    if (page) await page.focus();
  })());
});
