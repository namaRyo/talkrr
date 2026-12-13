// Android の Chrome は、Service Worker を通さないと通知を出せない。
// プッシュ通知は使わないので、ページを閉じれば通知は来ない。キャッシュもしない。
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const page = pages.find((p) => new URL(p.url).pathname === event.notification.data);
    // どちらの場合も、PIN の入力から始まる
    if (page) await page.focus();
    else await self.clients.openWindow(event.notification.data);
  })());
});
