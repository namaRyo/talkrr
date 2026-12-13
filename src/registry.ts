import { DurableObject } from "cloudflare:workers";
import { type Env, Throttle, randomId, sha256 } from "./util";

const SESSION_MS = 12 * 60 * 60 * 1000;

export type RoomRow = { id: string; name: string; createdAt: number };

/** 管理者のログインと、チャットの一覧（全体で 1 個） */
export class Registry extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;
  private throttle = new Throttle(this.sql, 15 * 60 * 1000);

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec("CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, name TEXT NOT NULL, createdAt INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, expiresAt INTEGER NOT NULL)");
    this.sql.exec(Throttle.SCHEMA);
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
  add(id: string, name: string) {
    this.sql.exec("INSERT INTO rooms VALUES (?, ?, ?)", id, name, Date.now());
  }
  has(id: string): boolean {
    return this.sql.exec("SELECT 1 FROM rooms WHERE id = ?", id).toArray().length > 0;
  }
  remove(id: string) {
    this.sql.exec("DELETE FROM rooms WHERE id = ?", id);
  }
}
