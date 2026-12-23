import { deleteLocalHistory } from "/local.js";

export async function burnAll(before = () => {}) {
  before();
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
