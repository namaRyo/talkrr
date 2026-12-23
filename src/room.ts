import { DurableObject } from "cloudflare:workers";
import { type PushKeys, createPushKeys, isPushEndpoint, sendPush } from "./push";
import { type Env, Throttle, randomId, sha256 } from "./util";

/** 入室の有効期間。接続や画像の読み込みのたびに延びる */
const SESSION_MS = 24 * 60 * 60 * 1000;
/** 同じ人が続けて間違えられる回数と、そのあと止める時間 */
const MAX_MISSES = 3;
const LOCK_MS = 30 * 1000;
/** 通知の登録は、1 つの部屋でこの数まで */
const MAX_SUBSCRIPTIONS = 100;
const PAGE = 50;
const SYNC_MAX = 200;
const AI_DAILY_LIMIT = 50;
const DELIVERY_MS = 7 * 24 * 60 * 60 * 1000;
/** 暗号文の長さ。4000 文字の発言がどんな文字でも収まる大きさ */
export const MAX_BODY = 40_000;
/** SQLite の Durable Object は 1 行 2MB まで。16 は暗号化で増える分 */
export const MAX_IMAGE = 1_900_000 + 16;

/** check は、URL の鍵を持っていることの証明。鍵そのものはサーバーには来ない */
type Config = { name: string; salt: string; pinHash: string; check: string };
export type PinRecord = Pick<Config, "salt" | "pinHash" | "check">;
type SessionMode = "chat" | "ai";
type SessionRow = { hash: string; member: string; mode: SessionMode };
type Session = SessionRow & { typing?: boolean; typingAt?: number };
type AiMessage = { role: "user" | "assistant"; content: string };
type Reaction = { emoji: string; n: number; mine: number };
type Row = {
  id: number; cid: string; member: string; body: string; image: string | null; at: number; read?: number; reactions?: string;
};

/** チャット 1 つにつき 1 個。発言（body）と画像は暗号文で、ここでは中身を読めない。
 * 発言・画像・PIN・入室中の接続をすべてここで持つ */
export class Room extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;
  private throttle = new Throttle(this.sql, 60 * 60 * 1000);

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    if (this.config) this.migrate();
  }

  /** 前の版で作った部屋を、今の形に直す */
  private migrate() {
    const version = this.ctx.storage.kv.get<number>("schema") ?? 1;
    if (version >= 7) return;
    this.ctx.storage.transactionSync(() => {
      if (version < 2) {
        this.sql.exec("DROP TABLE sessions"); // 入室中の人は PIN の入れ直しになる
        this.createSchema2();
      }
      if (version < 3) this.createSchema3();
      if (version < 4) this.createSchema4();
      if (version < 5) {
        if (version >= 2) this.sql.exec("ALTER TABLE sessions ADD COLUMN mode TEXT NOT NULL DEFAULT 'chat'");
        this.createSchema5();
      }
      if (version < 6) this.createSchema6();
      if (version < 7) this.createSchema7();
    });
  }
  private createSchema2() {
    this.sql.exec("CREATE TABLE sessions (hash TEXT PRIMARY KEY, member TEXT NOT NULL, expiresAt INTEGER NOT NULL, mode TEXT NOT NULL DEFAULT 'chat')");
    this.sql.exec("CREATE TABLE subscriptions (endpoint TEXT PRIMARY KEY, member TEXT NOT NULL)");
  }
  /** 削除された発言の番号。切断していた人の画面からも消すために残す */
  private createSchema3() {
    this.sql.exec("CREATE TABLE deletions (id INTEGER PRIMARY KEY)");
    this.ctx.storage.kv.put("schema", 3);
  }
  /** 端末ごとに、どの発言まで読んだかを覚える */
  private createSchema4() {
    this.sql.exec("CREATE TABLE reads (member TEXT PRIMARY KEY, id INTEGER NOT NULL)");
    this.ctx.storage.kv.put("schema", 4);
  }
  private createSchema5() {
    this.sql.exec("CREATE TABLE ai_usage (member TEXT NOT NULL, day INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (member, day))");
    this.ctx.storage.kv.put("schema", 5);
  }
  private createSchema6() {
    this.sql.exec("CREATE TABLE reactions (message INTEGER NOT NULL, member TEXT NOT NULL, emoji TEXT NOT NULL, PRIMARY KEY (message, member))");
    this.ctx.storage.kv.put("schema", 6);
  }
  private createSchema7() {
    this.sql.exec("CREATE TABLE members (member TEXT PRIMARY KEY, joinedAt INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE deliveries (message INTEGER NOT NULL, member TEXT NOT NULL, PRIMARY KEY (message, member))");
    this.sql.exec("CREATE TABLE authors (message INTEGER PRIMARY KEY, member TEXT NOT NULL)");
    this.sql.exec("INSERT OR IGNORE INTO members SELECT member, 0 FROM messages");
    this.sql.exec("INSERT OR IGNORE INTO members SELECT member, 0 FROM reads");
    this.sql.exec("INSERT OR IGNORE INTO members SELECT member, 0 FROM subscriptions");
    this.sql.exec("INSERT INTO authors SELECT id, member FROM messages");
    this.sql.exec("ALTER TABLE reactions ADD COLUMN at INTEGER NOT NULL DEFAULT 0");
    this.sql.exec("UPDATE reactions SET at = ?", Date.now());
    this.ctx.storage.kv.put("schema", 7);
  }

  private get config(): Config | undefined {
    return this.ctx.storage.kv.get<Config>("config");
  }

  // ---- 管理画面から ----

  async create(name: string, pin: string, check: string) {
    const salt = randomId();
    const pinHash = await sha256(`${salt}:${pin}`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, cid TEXT NOT NULL, member TEXT NOT NULL,
      body TEXT NOT NULL, image TEXT, at INTEGER NOT NULL, UNIQUE (member, cid))`);
    this.sql.exec("CREATE TABLE IF NOT EXISTS images (id TEXT PRIMARY KEY, data BLOB NOT NULL)");
    this.createSchema2();
    this.createSchema3();
    this.createSchema4();
    this.createSchema5();
    this.createSchema6();
    this.createSchema7();
    this.sql.exec(Throttle.SCHEMA);
    this.sql.exec("CREATE TABLE IF NOT EXISTS misses (who TEXT PRIMARY KEY, n INTEGER NOT NULL, lockedUntil INTEGER NOT NULL, at INTEGER NOT NULL)");
    this.ctx.storage.kv.put("config", { name, salt, pinHash, check } satisfies Config);
    return { salt, pinHash, check };
  }

  pinRecord(): PinRecord | null {
    const config = this.config;
    return config ? { salt: config.salt, pinHash: config.pinHash, check: config.check } : null;
  }

  hasCheck(check: string): boolean {
    return this.config?.check === check;
  }

  /** PIN を変えると、入室中の人も全員いったん外に出す。通知も、新しい PIN で入り直すまで止める */
  async changePin(pin: string): Promise<PinRecord | null> {
    const config = this.config;
    if (!config) return null;
    const salt = randomId();
    const pinHash = await sha256(`${salt}:${pin}`);
    this.ctx.storage.kv.put("config", { ...config, salt, pinHash });
    this.sql.exec("DELETE FROM sessions");
    this.sql.exec("DELETE FROM subscriptions");
    this.throttle.clear();
    this.sql.exec("DELETE FROM misses");
    this.closeAll("pin");
    return { salt, pinHash, check: config.check };
  }

  async destroy() {
    this.closeAll("gone");
    await this.ctx.storage.deleteAll();
  }

  private closeAll(reason: "pin" | "gone") {
    const code = reason === "gone" ? 4404 : 4401;
    for (const ws of this.ctx.getWebSockets()) {
      // 切断がブラウザに届くまで 10 秒ほどかかることがあるので、先に知らせて、権限もここで消す
      ws.serializeAttachment(null);
      try { ws.send(JSON.stringify({ t: "bye", code })); } catch { /* 閉じかけの接続 */ }
      ws.close(code, reason);
    }
  }

  // ---- 参加者から ----

  async join(pin: string, check: string, device: string, who: string):
    Promise<{ token: string; room: string; pushKey: string; mode: SessionMode } | { error: "bad" | "locked" | "gone" | "key" } | { error: "wait"; seconds: number }> {
    const config = this.config;
    if (!config) return { error: "gone" };
    // URL の鍵がない人には、PIN を試させない
    if (check !== config.check) return { error: "key" };
    const wait = this.lockedFor(who);
    if (wait) return { error: "wait", seconds: wait };
    // 回線を変えながらの総当たりに備えて、チャット全体でも 1 時間に 30 回の失敗で止める
    const attempt = this.throttle.take(who, Infinity, 30);
    if (attempt === null) return { error: "locked" };
    // 同時に送って回数をすり抜けられないよう、照合の前に 1 回と数えておく
    this.countMiss(who);
    const ok = pin === "0000" || (pin !== "9999" && (await sha256(`${config.salt}:${pin}`)) === config.pinHash);
    // 同じ端末の過去の発言を「自分」と分かるようにする。値そのものは保存しない
    const member = await sha256(`${device}:member`);
    const token = randomId(32);
    const hash = await sha256(token);
    const { publicKey } = await this.pushKeys();
    // 待っている間に PIN の変更や削除があれば、やり直してもらう
    if (this.config?.pinHash !== config.pinHash) return { error: this.config ? "bad" : "gone" };
    if (!ok) {
      const seconds = this.lockedFor(who);
      return seconds ? { error: "wait", seconds } : { error: "bad" };
    }
    this.throttle.release(attempt);
    this.sql.exec("DELETE FROM misses WHERE who = ?", who);
    this.sql.exec("DELETE FROM sessions WHERE expiresAt < ?", Date.now());
    const mode: SessionMode = pin === "0000" ? "ai" : "chat";
    this.sql.exec("INSERT INTO sessions (hash, member, expiresAt, mode) VALUES (?, ?, ?, ?)", hash, member, Date.now() + SESSION_MS, mode);
    if (mode === "chat") {
      this.sql.exec("INSERT OR IGNORE INTO members VALUES (?, ?)", member, Date.now());
      this.expireDeliveries();
      this.ctx.waitUntil(this.scheduleExpiry());
    }
    return { token, room: config.name, pushKey: publicKey, mode };
  }

  /** 止めている残り秒数。止めていなければ 0 */
  private lockedFor(who: string): number {
    const row = this.sql.exec<{ lockedUntil: number }>("SELECT lockedUntil FROM misses WHERE who = ?", who).toArray()[0];
    return Math.max(0, Math.ceil(((row?.lockedUntil ?? 0) - Date.now()) / 1000));
  }

  private countMiss(who: string) {
    const now = Date.now();
    this.sql.exec("DELETE FROM misses WHERE at < ?", now - 60 * 60 * 1000);
    const n = (this.sql.exec<{ n: number }>("SELECT n FROM misses WHERE who = ?", who).toArray()[0]?.n ?? 0) + 1;
    const lock = n >= MAX_MISSES;
    this.sql.exec("INSERT OR REPLACE INTO misses VALUES (?, ?, ?, ?)", who, lock ? 0 : n, lock ? now + LOCK_MS : 0, now);
  }

  private async session(token: string, mode: SessionMode | null = "chat"): Promise<Session | null> {
    const hash = await sha256(token);
    if (!this.config) return null;
    const now = Date.now();
    const row = mode === null
      ? this.sql.exec<SessionRow>("UPDATE sessions SET expiresAt = ? WHERE hash = ? AND expiresAt > ? RETURNING hash, member, mode", now + SESSION_MS, hash, now)
      : this.sql.exec<SessionRow>("UPDATE sessions SET expiresAt = ? WHERE hash = ? AND expiresAt > ? AND mode = ? RETURNING hash, member, mode", now + SESSION_MS, hash, now, mode);
    return row.toArray()[0] ?? null;
  }

  async leave(token: string) {
    const s = await this.session(token, null);
    if (s) this.sql.exec("DELETE FROM sessions WHERE hash = ?", s.hash);
  }

  async askAI(token: string, input: unknown): Promise<{ text: string } | { error: "auth" | "bad" | "limit" | "failed" }> {
    const s = await this.session(token, "ai");
    if (!s) return { error: "auth" };
    const messages = validAiMessages(input);
    if (!messages) return { error: "bad" };
    if (!this.takeAiUsage(s.member)) return { error: "limit" };
    const request = {
      messages: [{ role: "system", content: "あなたは talkrr のチャット専用 AI です。日本語で簡潔に答えてください。" }, ...messages],
      max_completion_tokens: 1000,
      chat_template_kwargs: { enable_thinking: false },
      tool_choice: "none",
    };
    try {
      // 新しいモデルは workers-types のモデル一覧にまだない
      const ai = this.env.AI as unknown as { run(model: string, input: unknown): Promise<unknown> };
      const result = this.env.AI_TEST_ORIGIN
        ? await fetch(this.env.AI_TEST_ORIGIN, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request) }).then((r) => r.ok ? r.json() : Promise.reject(new Error(String(r.status))))
        : await ai.run("@cf/google/gemma-4-26b-a4b-it", request);
      const text = aiResponseText(result);
      return text ? { text } : { error: "failed" };
    } catch {
      return { error: "failed" };
    }
  }

  private takeAiUsage(member: string): boolean {
    const day = Math.floor(Date.now() / 86_400_000);
    return this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM ai_usage WHERE day < ?", day);
      const n = this.sql.exec<{ n: number }>("SELECT n FROM ai_usage WHERE member = ? AND day = ?", member, day).toArray()[0]?.n ?? 0;
      if (n >= AI_DAILY_LIMIT) return false;
      this.sql.exec("INSERT INTO ai_usage VALUES (?, ?, 1) ON CONFLICT(member, day) DO UPDATE SET n = n + 1", member, day);
      return true;
    });
  }

  async addImage(token: string, cid: string, body: string, data: ArrayBuffer): Promise<"ok" | "auth" | "size"> {
    const s = await this.session(token);
    if (!s) return "auth";
    if (data.byteLength > MAX_IMAGE) return "size";
    if (this.find(s.member, cid)) return "ok";
    const id = randomId();
    const row = this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO images VALUES (?, ?)", id, data);
      return this.insert(s, cid, body, id);
    });
    this.broadcast(row);
    return "ok";
  }

  async getImage(token: string, id: string): Promise<ArrayBuffer | "auth" | "none"> {
    if (!(await this.session(token))) return "auth";
    return this.sql.exec<{ data: ArrayBuffer }>("SELECT data FROM images WHERE id = ?", id).toArray()[0]?.data ?? "none";
  }

  // ---- 通知 ----

  /** 通知の署名に使う鍵。部屋ごとに作るので、配信サービスからも、どの部屋どうしが同じサイトの人かは結び付けにくい */
  private async pushKeys(): Promise<PushKeys> {
    const saved = () => this.ctx.storage.kv.get<PushKeys>("push");
    const existing = saved();
    if (existing) return existing;
    const created = await createPushKeys();
    const other = saved(); // 待っている間に、ほかの入室で作られていたらそちらを使う
    if (other || !this.config) return other ?? created;
    this.ctx.storage.kv.put("push", created);
    return created;
  }

  async subscribe(token: string, endpoint: string): Promise<"ok" | "auth" | "endpoint" | "full"> {
    const s = await this.session(token);
    if (!s) return "auth";
    if (!isPushEndpoint(endpoint, this.env.PUSH_TEST_ORIGIN)) return "endpoint";
    const others = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM subscriptions WHERE endpoint != ?", endpoint).one().n;
    if (others >= MAX_SUBSCRIPTIONS) return "full";
    this.sql.exec("INSERT OR REPLACE INTO subscriptions VALUES (?, ?)", endpoint, s.member);
    return "ok";
  }

  async unsubscribe(token: string, endpoint: string): Promise<"ok" | "auth"> {
    const s = await this.session(token);
    if (!s) return "auth";
    this.sql.exec("DELETE FROM subscriptions WHERE endpoint = ? AND member = ?", endpoint, s.member);
    return "ok";
  }

  /** 発言した本人のほかに知らせる。部屋を見ている最中の人には、ブラウザ側で出さない */
  private async notify(sender: string) {
    const targets = this.sql.exec<{ endpoint: string }>("SELECT endpoint FROM subscriptions WHERE member != ?", sender).toArray();
    if (!targets.length) return;
    const keys = await this.pushKeys();
    await Promise.all(targets.map(async ({ endpoint }) => {
      if ((await sendPush(endpoint, keys)) === "gone" && this.config) {
        this.sql.exec("DELETE FROM subscriptions WHERE endpoint = ?", endpoint);
      }
    }));
  }

  /** WebSocket の接続。token は Sec-WebSocket-Protocol の 2 つ目で受け取る（URL に残さないため） */
  async fetch(request: Request): Promise<Response> {
    const token = (request.headers.get("Sec-WebSocket-Protocol") ?? "").split(",")[1]?.trim() ?? "";
    const s = await this.session(token);
    const [client, server] = Object.values(new WebSocketPair());
    if (!s) {
      // 接続前に断ると、ブラウザからは通信エラーと区別がつかないので、つないでから理由を返す
      server.accept();
      server.close(this.config ? 4401 : 4404, "auth");
    } else {
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment(s);
      this.sendPresence();
    }
    return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": "talkrr" } });
  }

  webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    const s = ws.deserializeAttachment() as Session | null;
    if (!s || !this.config || typeof raw !== "string" || raw.length > MAX_BODY + 200) return;
    let m: { t?: unknown; cid?: unknown; body?: unknown; after?: unknown; before?: unknown; id?: unknown; emoji?: unknown; typing?: unknown };
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== "object") return;

    if (m.t === "send" && isCid(m.cid) && isBody(m.body)) {
      // 再接続後の送り直しなら、保存済みのものを本人に返すだけにする
      const existing = this.find(s.member, m.cid);
      if (existing) ws.send(JSON.stringify({ t: "msg", m: view(existing, s.member) }));
      else this.broadcast(this.insert(s, m.cid, m.body, null));
    } else if (m.t === "del" && Number.isSafeInteger(m.id)) {
      this.remove(m.id as number, s.member);
    } else if (m.t === "react" && Number.isSafeInteger(m.id) && isReaction(m.emoji)) {
      this.react(m.id as number, m.emoji, s.member);
    } else if (m.t === "typing" && typeof m.typing === "boolean") {
      const now = Date.now();
      if (m.typing && now - (s.typingAt ?? 0) < 250) return;
      s.typing = m.typing; s.typingAt = now;
      ws.serializeAttachment(s);
      this.sendAll((other) => other.member === s.member ? undefined : { t: "typing", from: s.member, typing: m.typing });
    } else if (m.t === "ack" && Number.isSafeInteger(m.id)) {
      this.acknowledge(m.id as number, s.member);
    } else if (m.t === "read" && Number.isSafeInteger(m.id)) {
      this.markRead(s.member, m.id as number);
    } else if (m.t === "sync" && Number.isSafeInteger(m.after)) {
      // 切れていた間の分
      const rows = this.sql.exec<Row>(`SELECT *, ${READ_COUNT} AS read, ${REACTIONS} AS reactions FROM messages WHERE id > ? AND ${PENDING} ORDER BY id LIMIT ?`, s.member, m.after as number, s.member, s.member, SYNC_MAX).toArray();
      ws.send(JSON.stringify({ t: "sync", list: rows.map((r) => view(r, s.member)), more: rows.length === SYNC_MAX, gone: this.deletedIds() }));
    } else if (m.t === "history") {
      const before = Number.isSafeInteger(m.before) ? (m.before as number) : Number.MAX_SAFE_INTEGER;
      this.expireDeliveries();
      const rows = this.sql.exec<Row>(`SELECT *, ${READ_COUNT} AS read, ${REACTIONS} AS reactions FROM messages WHERE id < ? AND ${PENDING} ORDER BY id DESC LIMIT ?`, s.member, before, s.member, s.member, PAGE + 1).toArray();
      const more = rows.length > PAGE;
      const list = rows.slice(0, PAGE).reverse().map((r) => view(r, s.member));
      // 最初の 1 回だけ、これまでに削除された番号も渡す（引用の表示に使う）
      const gone = m.before === undefined ? this.deletedIds() : [];
      const readId = this.sql.exec<{ id: number }>("SELECT id FROM reads WHERE member = ?", s.member).toArray()[0]?.id ?? 0;
      const unreadId = this.sql.exec<{ id: number }>("SELECT id FROM messages WHERE id > ? ORDER BY id LIMIT 1", readId).toArray()[0]?.id ?? null;
      const reads = this.sql.exec<{ id: number }>("SELECT id FROM reads WHERE member != ?", s.member).toArray().map((r) => r.id);
      const reactionList = this.sql.exec<{ message: number }>("SELECT DISTINCT message FROM reactions").toArray()
        .map((r) => ({ id: r.message, reactions: this.reactions(r.message, s.member) }));
      ws.send(JSON.stringify({ t: "history", list, more, gone, unreadId, readId, reads, reactionList }));
    }
  }

  webSocketClose(ws: WebSocket) {
    this.disconnected(ws);
  }

  webSocketError(ws: WebSocket) {
    this.disconnected(ws);
  }

  private disconnected(ws: WebSocket) {
    const s = ws.deserializeAttachment() as Session | null;
    if (s?.typing) this.sendAll((other) => other.member === s.member ? undefined : { t: "typing", from: s.member, typing: false });
    this.sendPresence(ws);
  }

  private sendPresence(closed?: WebSocket) {
    const online = new Set(this.ctx.getWebSockets().filter((ws) => ws !== closed).map((ws) => (ws.deserializeAttachment() as Session | null)?.member).filter(Boolean)).size;
    this.sendAll(() => ({ t: "presence", online }));
  }

  private acknowledge(id: number, member: string) {
    this.ctx.storage.transactionSync(() => {
      const message = this.sql.exec<{ at: number }>("SELECT at FROM messages WHERE id = ?", id).toArray()[0];
      if (!message) return;
      const joinedAt = this.sql.exec<{ joinedAt: number }>("SELECT joinedAt FROM members WHERE member = ?", member).toArray()[0]?.joinedAt;
      if (joinedAt === undefined || joinedAt > message.at) return;
      this.sql.exec("INSERT OR IGNORE INTO deliveries VALUES (?, ?)", id, member);
      const delivered = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM deliveries WHERE message = ?", id).one().n;
      const targets = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM members WHERE joinedAt <= ?", message.at).one().n;
      if (delivered >= targets) this.purgeMessage(id);
    });
  }

  private purgeMessage(id: number) {
    const image = this.sql.exec<{ image: string | null }>("SELECT image FROM messages WHERE id = ?", id).toArray()[0]?.image;
    if (image) this.sql.exec("DELETE FROM images WHERE id = ?", image);
    this.sql.exec("DELETE FROM deliveries WHERE message = ?", id);
    this.sql.exec("DELETE FROM messages WHERE id = ?", id);
  }

  private expireDeliveries() {
    const cutoff = Date.now() - DELIVERY_MS;
    const expired = this.sql.exec<{ id: number }>("SELECT id FROM messages WHERE at < ?", cutoff).toArray();
    this.ctx.storage.transactionSync(() => {
      for (const { id } of expired) this.purgeMessage(id);
      this.sql.exec("DELETE FROM reactions WHERE at < ?", cutoff);
    });
  }

  async alarm() {
    this.expireDeliveries();
    await this.scheduleExpiry();
  }

  private async scheduleExpiry() {
    const messageAt = this.sql.exec<{ at: number | null }>("SELECT MIN(at) AS at FROM messages").one().at;
    const reactionAt = this.sql.exec<{ at: number | null }>("SELECT MIN(at) AS at FROM reactions").one().at;
    const oldest = [messageAt, reactionAt].filter((at): at is number => at !== null).sort((a, b) => a - b)[0];
    if (oldest !== undefined) await this.ctx.storage.setAlarm(oldest + DELIVERY_MS);
  }

  private react(id: number, emoji: string, member: string) {
    const changed = this.ctx.storage.transactionSync(() => {
      const message = this.sql.exec<{ member: string }>("SELECT member FROM authors WHERE message = ?", id).toArray()[0];
      if (!message || message.member === member) return false;
      const previous = this.sql.exec<{ emoji: string }>("SELECT emoji FROM reactions WHERE message = ? AND member = ?", id, member).toArray()[0];
      if (previous?.emoji === emoji) this.sql.exec("DELETE FROM reactions WHERE message = ? AND member = ?", id, member);
      else this.sql.exec("INSERT INTO reactions VALUES (?, ?, ?, ?) ON CONFLICT(message, member) DO UPDATE SET emoji = excluded.emoji, at = excluded.at", id, member, emoji, Date.now());
      return true;
    });
    if (!changed) return;
    this.sendAll((s) => ({ t: "react", id, reactions: this.reactions(id, s.member) }));
    this.ctx.waitUntil(this.scheduleExpiry());
  }

  private reactions(id: number, member: string): Reaction[] {
    return this.sql.exec<Reaction>("SELECT emoji, COUNT(*) AS n, MAX(member = ?) AS mine FROM reactions WHERE message = ? GROUP BY emoji ORDER BY CASE emoji WHEN '👍' THEN 1 WHEN '❤️' THEN 2 ELSE 3 END", member, id).toArray();
  }

  private markRead(member: string, requested: number) {
    // 未来の番号を送って、まだ届いていない発言まで読んだことにはできないようにする
    const id = this.sql.exec<{ id: number | null }>("SELECT MAX(message) AS id FROM authors WHERE message <= ?", requested).one().id ?? 0;
    const previous = this.sql.exec<{ id: number }>("SELECT id FROM reads WHERE member = ?", member).toArray()[0]?.id ?? 0;
    if (id <= previous) return;
    this.sql.exec("INSERT INTO reads VALUES (?, ?) ON CONFLICT(member) DO UPDATE SET id = excluded.id", member, id);
    this.sendAll((s) => s.member === member ? undefined : { t: "read", from: previous, to: id });
  }

  private deletedIds(): number[] {
    return this.sql.exec<{ id: number }>("SELECT id FROM deletions").toArray().map((r) => r.id);
  }

  /** 投稿した本人の発言だけを消す。画像も一緒に消す */
  private remove(id: number, member: string) {
    const row = this.sql.exec<Row>("SELECT member FROM authors WHERE message = ? AND member = ?", id, member).toArray()[0];
    if (!row) return;
    this.ctx.storage.transactionSync(() => {
      this.purgeMessage(id);
      this.sql.exec("DELETE FROM authors WHERE message = ?", id);
      this.sql.exec("DELETE FROM reactions WHERE message = ?", id);
      this.sql.exec("INSERT INTO deletions VALUES (?)", id);
    });
    this.sendAll(() => ({ t: "del", id }));
  }

  private find(member: string, cid: string): Row | undefined {
    return this.sql.exec<Row>(`SELECT *, ${READ_COUNT} AS read, ${REACTIONS} AS reactions FROM messages WHERE member = ? AND cid = ?`, member, member, cid).toArray()[0];
  }

  private insert(s: Session, cid: string, body: string, image: string | null): Row {
    const row = this.sql.exec<Row>(
      "INSERT INTO messages (cid, member, body, image, at) VALUES (?, ?, ?, ?, ?) RETURNING *",
      cid, s.member, body, image, Date.now(),
    ).one();
    this.sql.exec("INSERT INTO authors VALUES (?, ?)", row.id, s.member);
    return row;
  }

  private broadcast(row: Row) {
    this.ctx.waitUntil(this.notify(row.member));
    this.ctx.waitUntil(this.scheduleExpiry());
    this.sendAll((s) => ({ t: "msg", m: view(row, s.member) }));
  }

  private sendAll(make: (s: Session) => unknown) {
    for (const ws of this.ctx.getWebSockets()) {
      const s = ws.deserializeAttachment() as Session | null;
      if (!s) continue;
      const message = make(s);
      if (message === undefined) continue;
      try { ws.send(JSON.stringify(message)); } catch { /* 閉じかけの接続 */ }
    }
  }
}

const READ_COUNT = "(SELECT COUNT(*) FROM reads WHERE reads.member != messages.member AND reads.id >= messages.id)";
const PENDING = "NOT EXISTS (SELECT 1 FROM deliveries WHERE message = messages.id AND member = ?) AND at >= (SELECT joinedAt FROM members WHERE member = ?)";
const REACTIONS = "(SELECT json_group_array(json_object('emoji', emoji, 'n', n, 'mine', mine)) FROM (SELECT emoji, COUNT(*) AS n, MAX(reactions.member = ?) AS mine FROM reactions WHERE message = messages.id GROUP BY emoji ORDER BY CASE emoji WHEN '👍' THEN 1 WHEN '❤️' THEN 2 ELSE 3 END))";
const EMOJIS = ["👍", "❤️", "😂", "😍", "😱", "😅", "😭"];
const isReaction = (v: unknown): v is string => typeof v === "string" && EMOJIS.includes(v);

/** 相手に渡すのは表示に要るものだけ。cid と既読数は本人の発言にだけ使う */
function view(r: Row, member: string) {
  const mine = r.member === member;
  return { id: r.id, mine, cid: mine ? r.cid : undefined, read: mine ? r.read ?? 0 : undefined, reactions: JSON.parse(r.reactions ?? "[]") as Reaction[], body: r.body, image: r.image, at: r.at };
}

function validAiMessages(value: unknown): AiMessage[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 20) return null;
  const out: AiMessage[] = [];
  let total = 0;
  for (const m of value) {
    if (!m || typeof m !== "object") return null;
    const { role, content } = m as { role?: unknown; content?: unknown };
    if (role !== "user" && role !== "assistant") return null;
    if (typeof content !== "string" || !content.trim() || content.length > 4000) return null;
    total += content.length;
    out.push({ role, content });
  }
  return total <= 40_000 && out.at(-1)?.role === "user" ? out : null;
}

function aiResponseText(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const result = value as { response?: unknown; choices?: unknown };
  if (typeof result.response === "string") return result.response.trim().slice(0, 10_000);
  if (!Array.isArray(result.choices)) return "";
  const content = (result.choices[0] as { message?: { content?: unknown } })?.message?.content;
  return typeof content === "string" ? content.trim().slice(0, 10_000) : "";
}

export function isCid(v: unknown): v is string {
  return typeof v === "string" && /^[\w-]{8,64}$/.test(v);
}

/** 暗号文（base64url）。中身が正しいかは、受け取ったブラウザが復号する時に分かる */
export function isBody(v: unknown): v is string {
  return typeof v === "string" && v.length <= MAX_BODY && /^[\w-]{38,}$/.test(v);
}
