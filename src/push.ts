/**
 * Web Push（VAPID、RFC 8292）。中身のない合図だけを送るので、配信サービスに発言や部屋の情報は渡らない。
 * どの部屋かは、ブラウザ側で部屋ごとに分けて登録した Service Worker が知っている。
 */
export type PushKeys = { publicKey: string; privateJwk: JsonWebKey };

const ALGORITHM = { name: "ECDSA", namedCurve: "P-256" };
/** 配信サービスが、問題のある送り主に連絡するための宛先 */
const CONTACT = "https://talkrr.ikuyama.net";

const base64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const encode = (v: unknown) => base64url(new TextEncoder().encode(JSON.stringify(v)));

export async function createPushKeys(): Promise<PushKeys> {
  const pair = (await crypto.subtle.generateKey(ALGORITHM, true, ["sign", "verify"])) as CryptoKeyPair;
  return {
    publicKey: base64url(new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer)),
    privateJwk: (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey,
  };
}

/** 宛先はブラウザから届くので、知っている配信サービスだけに限る（ほかのサーバーへの踏み台にさせない） */
export function isPushEndpoint(v: unknown, testOrigin?: string): v is string {
  if (typeof v !== "string" || v.length > 1000) return false;
  let u: URL;
  try { u = new URL(v); } catch { return false; }
  if (testOrigin && u.origin === testOrigin) return true;
  return u.protocol === "https:" && !u.port && !u.username &&
    [".googleapis.com", ".google.com", ".push.services.mozilla.com", ".push.apple.com", ".notify.windows.com"].some((s) => u.hostname.endsWith(s));
}

/** 届けば ok、登録がもう無効なら gone、それ以外は error */
export async function sendPush(endpoint: string, keys: PushKeys): Promise<"ok" | "gone" | "error"> {
  try {
    const key = await crypto.subtle.importKey("jwk", keys.privateJwk, ALGORITHM, false, ["sign"]);
    const claims = { aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60, sub: CONTACT };
    const unsigned = `${encode({ typ: "JWT", alg: "ES256" })}.${encode(claims)}`;
    const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(unsigned)));
    const r = await fetch(endpoint, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      headers: {
        Authorization: `vapid t=${unsigned}.${base64url(signature)}, k=${keys.publicKey}`,
        TTL: "86400",
        Urgency: "high",
        Topic: "new", // 端末が圏外の間にたまった分は、1 つにまとめる
      },
    });
    await r.body?.cancel();
    if (r.status === 404 || r.status === 410) return "gone";
    return r.ok ? "ok" : "error";
  } catch { return "error"; }
}
