// アプリとしてのインストール（PWA）と、このブラウザが知っている部屋の一覧

export const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
export const installed = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

/** 鍵を保存してある部屋。名前は、入室した時と管理画面を開いた時に保存したもの */
export function knownRooms() {
  try {
    return Object.keys(localStorage).map((k) => k.match(/^key:([\w-]{22})$/)?.[1]).filter(Boolean)
      .map((id) => ({ id, name: localStorage.getItem(`room:${id}`) ?? "" }))
      .sort((a, b) => a.name.localeCompare(b.name, "ja"));
  } catch { return []; }
}

let prompt = null;
/**
 * インストールできるようにする。onChange は、ボタンで入れられるかどうかが変わった時に呼ぶ。
 * iPhone のホーム画面のアプリは Safari と保存場所が別で、保存した鍵を読めない。
 * マニフェストを付けなければ今の URL がそのまま入口になるので、付けずに、# の後ろの鍵ごと追加してもらう。
 */
export function setupInstall(onChange) {
  if (ios) return;
  // ブラウザが自動で出す案内は、入室画面が何のページか分かってしまうので止める
  addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); prompt = e; onChange(); });
  addEventListener("appinstalled", () => { prompt = null; onChange(); });
  const link = document.createElement("link");
  link.rel = "manifest"; link.href = "/manifest.webmanifest";
  document.head.append(link);
}
export const canPrompt = () => prompt !== null;
export async function install() {
  const p = prompt;
  prompt = null; // 1 回しか使えない
  await p?.prompt();
}
