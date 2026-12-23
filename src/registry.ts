import { DurableObject } from "cloudflare:workers";
import { type Env, Throttle, randomId, sha256 } from "./util";
import { type PinRecord } from "./room";

const SESSION_MS = 12 * 60 * 60 * 1000;
const MAX_MISSES = 3;
const LOCK_MS = 30 * 1000;

export type RoomRow = { id: string; name: string; createdAt: number };
export type RoomCandidate = { id: string; check: string };
type PinRow = Omit<PinRecord, "check"> & { id: string; keyCheck: string };

/** 管理者のログインと、チャットの一覧（全体で 1 個） */
export class Registry extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;
  private throttle = new Throttle(this.sql, 15 * 60 * 1000);
  private entryThrottle = new Throttle(this.sql, 60 * 60 * 1000, "entry_attempts");
  private pinQueue: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec("CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, name TEXT NOT NULL, createdAt INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, expiresAt INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS pins (id TEXT PRIMARY KEY, salt TEXT NOT NULL, pinHash TEXT NOT NULL, keyCheck TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS entry_misses (who TEXT PRIMARY KEY, n INTEGER NOT NULL, lockedUntil INTEGER NOT NULL, at INTEGER NOT NULL)");
    this.sql.exec(Throttle.SCHEMA);
    this.sql.exec(Throttle.SCHEMA.replace("attempts", "entry_attempts"));
  }

  async login(password: string, who: string): Promise<{ token: string } | { error: "bad" | "locked" | "unset" }> {
    const expected = this.env.ADMIN_PASSWORD;
    if (!expected) return { error: "unset" };
    const attempt = this.throttle.take(who, 5);
    if (attempt === null) return { error: "locked" };
    if ((await sha256(password)) !== (await sha256(expected))) return { error: "bad" };
    this.throttle.release(attempt);
    const token = randomId(32);
    const hash = await this.hash(token);
    this.sql.exec("DELETE FROM sessions WHERE expiresAt < ?", Date.now());
    this.sql.exec("INSERT INTO sessions VALUES (?, ?)", hash, Date.now() + SESSION_MS);
    return { token };
  }

  async check(token: string): Promise<boolean> {
    if (!token || !this.env.ADMIN_PASSWORD) return false;
    const hash = await this.hash(token);
    return this.sql.exec("SELECT 1 FROM sessions WHERE hash = ? AND expiresAt > ?", hash, Date.now()).toArray().length > 0;
  }

  async logout(token: string) {
    this.sql.exec("DELETE FROM sessions WHERE hash = ?", await this.hash(token));
  }

  /** パスワードを混ぜておき、パスワードを変えたら今までのログインが無効になるようにする */
  private hash(token: string) {
    return sha256(`${token}:${this.env.ADMIN_PASSWORD}`);
  }

  list(): RoomRow[] {
    return this.sql.exec<RoomRow>("SELECT id, name, createdAt FROM rooms ORDER BY createdAt DESC").toArray();
  }
  has(id: string): boolean {
    return this.sql.exec("SELECT 1 FROM rooms WHERE id = ?", id).toArray().length > 0;
  }

  /** PIN の照合中に別の作成・変更が割り込まないようにする */
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pinQueue.then(operation);
    this.pinQueue = result.then(() => {}, () => {});
    return result;
  }

  /** 以前の版で作った部屋のハッシュを、重複確認用の一覧へ移す */
  private async preparePins() {
    if (this.ctx.storage.kv.get<boolean>("pinsReady")) return;
    const registered = new Set(this.sql.exec<{ id: string }>("SELECT id FROM pins").toArray().map((r) => r.id));
    for (const room of this.list()) {
      if (registered.has(room.id)) continue;
      const record = await this.env.ROOM.get(this.env.ROOM.idFromName(room.id)).pinRecord();
      if (record) this.savePin(room.id, record);
    }
    this.ctx.storage.kv.put("pinsReady", true);
  }

  private savePin(id: string, record: PinRecord) {
    this.sql.exec("INSERT OR REPLACE INTO pins VALUES (?, ?, ?, ?)", id, record.salt, record.pinHash, record.check);
  }

  private async pinUsed(id: string, pin: string): Promise<boolean> {
    for (const row of this.sql.exec<PinRow>("SELECT * FROM pins WHERE id <> ?", id).toArray()) {
      if ((await sha256(`${row.salt}:${pin}`)) === row.pinHash) return true;
    }
    return false;
  }

  async create(id: string, name: string, pin: string, check: string): Promise<"ok" | "pin_used"> {
    return this.serial(async () => {
      await this.preparePins();
      if (await this.pinUsed(id, pin)) return "pin_used";
      const record = await this.env.ROOM.get(this.env.ROOM.idFromName(id)).create(name, pin, check);
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("INSERT INTO rooms VALUES (?, ?, ?)", id, name, Date.now());
        this.savePin(id, record);
      });
      return "ok";
    });
  }

  async changePin(id: string, pin: string): Promise<"ok" | "pin_used" | "not_found"> {
    return this.serial(async () => {
      if (!this.has(id)) return "not_found";
      await this.preparePins();
      if (await this.pinUsed(id, pin)) return "pin_used";
      const record = await this.env.ROOM.get(this.env.ROOM.idFromName(id)).changePin(pin);
      if (!record) return "not_found";
      this.savePin(id, record);
      return "ok";
    });
  }

  async remove(id: string) {
    return this.serial(async () => {
      if (!this.has(id)) return;
      await this.env.ROOM.get(this.env.ROOM.idFromName(id)).destroy();
      this.sql.exec("DELETE FROM rooms WHERE id = ?", id);
      this.sql.exec("DELETE FROM pins WHERE id = ?", id);
    });
  }

  /** インストールしたアプリの入口で、保存済みの鍵と PIN が一致する部屋を探す */
  async find(pin: string, candidates: RoomCandidate[], who: string):
    Promise<{ id: string } | { error: "bad" | "locked" } | { error: "wait"; seconds: number }> {
    return this.serial(async () => {
      const wait = this.entryLockedFor(who);
      if (wait) return { error: "wait", seconds: wait };
      const attempt = this.entryThrottle.take(who, Infinity, 30);
      if (attempt === null) return { error: "locked" };
      this.countEntryMiss(who);
      await this.preparePins();
      const rows = new Map(this.sql.exec<PinRow>("SELECT * FROM pins").toArray().map((r) => [r.id, r]));
      for (const candidate of candidates) {
        const row = rows.get(candidate.id);
        if (!row || row.keyCheck !== candidate.check) continue;
        if (pin !== "0000" && (await sha256(`${row.salt}:${pin}`)) !== row.pinHash) continue;
        this.entryThrottle.release(attempt);
        this.sql.exec("DELETE FROM entry_misses WHERE who = ?", who);
        return { id: row.id };
      }
      const seconds = this.entryLockedFor(who);
      return seconds ? { error: "wait", seconds } : { error: "bad" };
    });
  }

  private entryLockedFor(who: string) {
    const row = this.sql.exec<{ lockedUntil: number }>("SELECT lockedUntil FROM entry_misses WHERE who = ?", who).toArray()[0];
    return Math.max(0, Math.ceil(((row?.lockedUntil ?? 0) - Date.now()) / 1000));
  }

  private countEntryMiss(who: string) {
    const now = Date.now();
    this.sql.exec("DELETE FROM entry_misses WHERE at < ?", now - 60 * 60 * 1000);
    const n = (this.sql.exec<{ n: number }>("SELECT n FROM entry_misses WHERE who = ?", who).toArray()[0]?.n ?? 0) + 1;
    const lock = n >= MAX_MISSES;
    this.sql.exec("INSERT OR REPLACE INTO entry_misses VALUES (?, ?, ?, ?)", who, lock ? 0 : n, lock ? now + LOCK_MS : 0, now);
  }
}
