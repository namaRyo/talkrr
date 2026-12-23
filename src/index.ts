import { type Env, clientKey, randomId } from "./util";
import { MAX_IMAGE, isBody, isCid } from "./room";
export { Room } from "./room";
export { Registry } from "./registry";

const HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "Strict-Transport-Security": "max-age=31536000",
};
const COOKIE = "talkrr_admin";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    // 暗号化されない接続は使わせない（手元での開発は除く）
    if (url.protocol === "http:" && !["localhost", "127.0.0.1"].includes(url.hostname)) {
      url.protocol = "https:";
      return new Response(null, { status: 308, headers: { Location: url.href } });
    }
    const response = await route(request, env, url);
    if (response.status === 101) return response;
    const out = new Response(response.body, response);
    for (const [k, v] of Object.entries(HEADERS)) out.headers.set(k, v);
    return out;
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname;
  const who = clientKey(request.headers.get("CF-Connecting-IP") ?? "local");

  if (path.startsWith("/api/")) {
    // ほかのサイトからの操作を断る
    const origin = request.headers.get("Origin");
    if (origin && origin !== url.origin) return json({ error: "origin" }, 403);
    if (path.startsWith("/api/admin/")) return admin(request, env, url, who);
    if (path === "/api/enter" && request.method === "POST") return enter(request, env, who);
    const m = path.match(/^\/api\/r\/([\w-]{22})\/(join|leave|ws|image|push|ai)(?:\/([\w-]{22}))?$/);
    if (m) return room(request, env, url, who, m[1], m[2], m[3]);
    return json({ error: "not_found" }, 404);
  }

  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method Not Allowed", { status: 405 });
  if (path === "/") return page(env, url, "/home", request);
  if (path === "/admin") return page(env, url, "/admin", request);
  if (/^\/r\/[\w-]{22}$/.test(path)) return page(env, url, "/room", request);
  if (/^\/[\w-]+\.(js|css|svg|png|webmanifest|txt)$/.test(path)) return page(env, url, path, request);
  return new Response("Not Found", { status: 404 });
}

function page(env: Env, url: URL, path: string, request: Request) {
  return env.ASSETS.fetch(new Request(new URL(path, url.origin), { method: request.method, headers: request.headers }));
}

async function body(request: Request): Promise<Record<string, unknown>> {
  try {
    const v = await request.json();
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch { return {}; }
}
const isPin = (v: unknown): v is string => typeof v === "string" && /^\d{4}$/.test(v);
const isChatPin = (v: unknown): v is string => isPin(v) && v !== "0000" && v !== "9999";
const isCheck = (v: unknown): v is string => typeof v === "string" && /^[\w-]{43}$/.test(v);
const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

async function enter(request: Request, env: Env, who: string): Promise<Response> {
  const b = await body(request);
  const candidates = b.rooms;
  const valid = (v: unknown): v is { id: string; check: string } => {
    if (!v || typeof v !== "object") return false;
    const r = v as Record<string, unknown>;
    return typeof r.id === "string" && /^[\w-]{22}$/.test(r.id) && isCheck(r.check);
  };
  if (!isPin(b.pin) || !Array.isArray(candidates) || candidates.length === 0 || candidates.length > 100 ||
    !candidates.every(valid) || new Set(candidates.map((r) => r.id)).size !== candidates.length) return json({ error: "bad" }, 400);
  const registry = env.REGISTRY.get(env.REGISTRY.idFromName("main"));
  const r = await registry.find(b.pin, candidates, who);
  return "id" in r ? json(r) : json(r, { bad: 401, wait: 429, locked: 429 }[r.error]);
}

async function admin(request: Request, env: Env, url: URL, who: string): Promise<Response> {
  const registry = env.REGISTRY.get(env.REGISTRY.idFromName("main"));
  const action = url.pathname.slice("/api/admin/".length);
  const secure = url.protocol === "https:" ? "; Secure" : "";
  const cookie = (value: string, age: number) =>
    ({ "Set-Cookie": `${COOKIE}=${value}; Path=/api/admin; HttpOnly; SameSite=Strict; Max-Age=${age}${secure}` });
  const method = request.method;

  if (action === "login" && method === "POST") {
    const r = await registry.login(str((await body(request)).password, 500), who);
    if ("token" in r) return json({ ok: true }, 200, cookie(r.token, 12 * 60 * 60));
    return json({ error: r.error }, { bad: 401, locked: 429, unset: 503 }[r.error]);
  }

  const token = (request.headers.get("Cookie") ?? "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]+)`))?.[1] ?? "";
  if (!(await registry.check(token))) return json({ error: "auth" }, 401);

  if (action === "logout" && method === "POST") {
    await registry.logout(token);
    return json({ ok: true }, 200, cookie("", 0));
  }
  if (action === "rooms" && method === "GET") return json({ rooms: await registry.list() });
  if (action === "rooms" && method === "POST") {
    const b = await body(request);
    const name = str(b.name, 50) || "チャット";
    if (!isPin(b.pin)) return json({ error: "pin" }, 400);
    if (!isChatPin(b.pin)) return json({ error: "ai_pin" }, 400);
    if (!isCheck(b.check)) return json({ error: "key" }, 400);
    const id = randomId();
    const result = await registry.create(id, name, b.pin, b.check);
    return result === "ok" ? json({ id, name }, 201) : json({ error: result }, 409);
  }
  const c = action.match(/^rooms\/([\w-]{22})\/check$/);
  if (c && method === "POST" && (await registry.has(c[1]))) {
    return json({ ok: await env.ROOM.get(env.ROOM.idFromName(c[1])).hasCheck(str((await body(request)).check, 43)) });
  }
  const m = action.match(/^rooms\/([\w-]{22})$/);
  if (m && (await registry.has(m[1]))) {
    if (method === "PATCH") {
      const pin = (await body(request)).pin;
      if (!isPin(pin)) return json({ error: "pin" }, 400);
      if (!isChatPin(pin)) return json({ error: "ai_pin" }, 400);
      const result = await registry.changePin(m[1], pin);
      return result === "ok" ? json({ ok: true }) : json({ error: result }, { pin_used: 409, not_found: 404 }[result]);
    }
    if (method === "DELETE") {
      await registry.remove(m[1]);
      return json({ ok: true });
    }
  }
  return json({ error: "not_found" }, 404);
}

async function room(request: Request, env: Env, url: URL, who: string, id: string, action: string, imageId?: string): Promise<Response> {
  const stub = env.ROOM.get(env.ROOM.idFromName(id));
  const token = (request.headers.get("Authorization") ?? "").replace(/^Bearer /, "");
  const method = request.method;

  if (action === "ws" && !imageId) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return json({ error: "upgrade" }, 426);
    return stub.fetch(request);
  }
  if (action === "join" && method === "POST" && !imageId) {
    const b = await body(request);
    if (!isPin(b.pin) || !isCid(b.device)) return json({ error: "bad" }, 400);
    const r = await stub.join(b.pin, str(b.check, 43), b.device, who);
    return "token" in r ? json(r) : json(r, { bad: 401, wait: 429, locked: 429, gone: 404, key: 403 }[r.error]);
  }
  if (action === "leave" && method === "POST" && !imageId) {
    await stub.leave(token);
    return json({ ok: true });
  }
  if (action === "push" && (method === "POST" || method === "DELETE") && !imageId) {
    const endpoint = str((await body(request)).endpoint, 1001);
    const r = await (method === "POST" ? stub.subscribe(token, endpoint) : stub.unsubscribe(token, endpoint));
    return r === "ok" ? json({ ok: true }) : json({ error: r }, { auth: 401, endpoint: 400, full: 409 }[r]);
  }
  if (action === "ai" && method === "POST" && !imageId) {
    const r = await stub.askAI(token, (await body(request)).messages);
    if ("text" in r) return json(r);
    return json(r, { auth: 401, bad: 400, limit: 429, failed: 502 }[r.error]);
  }
  if (action === "image" && method === "POST" && !imageId) {
    const cid = url.searchParams.get("cid");
    const message = request.headers.get("X-Message");
    if (!isCid(cid) || !isBody(message)) return json({ error: "bad" }, 400);
    if (Number(request.headers.get("Content-Length") ?? Infinity) > MAX_IMAGE) return json({ error: "size" }, 413);
    const r = await stub.addImage(token, cid, message, await request.arrayBuffer());
    return r === "ok" ? json({ ok: true }) : json({ error: r }, { auth: 401, size: 413 }[r]);
  }
  if (action === "image" && method === "GET" && imageId) {
    const r = await stub.getImage(token, imageId);
    if (r === "auth") return json({ error: r }, 401);
    if (r === "none") return json({ error: r }, 404);
    return new Response(r, { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } });
  }
  return json({ error: "not_found" }, 404);
}
