// 発言と画像の暗号化。鍵は URL の # の後ろにあり、サーバーには送らない。
// 鍵（32 バイト）から HKDF で、暗号化の鍵（AES-256-GCM）と、鍵を持っていることの証明（check）を別々に作る。
// check から元の鍵や暗号化の鍵は計算できない。

const enc = new TextEncoder();
const KEY_RE = /^#?([\w-]{43})/;

export function toBase64(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function fromBase64(text) {
  return Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

export const newKey = () => toBase64(crypto.getRandomValues(new Uint8Array(32)));
/** URL の # から後ろを渡すと鍵を返す。なければ null */
export const keyFromHash = (hash) => hash.match(KEY_RE)?.[1] ?? null;

export async function openKey(key) {
  const base = await crypto.subtle.importKey("raw", fromBase64(key), "HKDF", false, ["deriveKey", "deriveBits"]);
  const params = (info) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: enc.encode(info) });
  const aes = await crypto.subtle.deriveKey(params("talkrr v1 encrypt"), base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const check = toBase64(new Uint8Array(await crypto.subtle.deriveBits(params("talkrr v1 check"), base, 256)));
  const newIv = () => crypto.getRandomValues(new Uint8Array(12));

  return {
    check,
    /** 発言 1 つ分（JSON にできるもの）→ 文字列。先頭 12 バイトが IV */
    async seal(value) {
      const iv = newIv();
      const data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aes, enc.encode(JSON.stringify(value))));
      const out = new Uint8Array(12 + data.length);
      out.set(iv); out.set(data, 12);
      return toBase64(out);
    },
    async open(text) {
      const b = fromBase64(text);
      const data = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b.subarray(0, 12) }, aes, b.subarray(12));
      return JSON.parse(new TextDecoder().decode(data));
    },
    /** 画像。IV は発言の暗号文の中に入れるので、別の画像にすり替えられると開けない */
    async sealBytes(bytes) {
      const iv = newIv();
      return { iv: toBase64(iv), data: await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aes, bytes) };
    },
    openBytes: (iv, bytes) => crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(iv) }, aes, bytes),
  };
}
