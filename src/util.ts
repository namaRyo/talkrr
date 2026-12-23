export interface Env {
  ASSETS: Fetcher;
  ROOM: DurableObjectNamespace<import("./room").Room>;
  REGISTRY: DurableObjectNamespace<import("./registry").Registry>;
  AI: Ai;
  ADMIN_PASSWORD?: string;
  /** テストの時だけ、Workers AI の代わりに使うサーバー */
  AI_TEST_ORIGIN?: string;
  /** テストの時だけ、通知の宛先として認めるサーバー */
  PUSH_TEST_ORIGIN?: string;
}

/** 推測できないランダムな文字列（16 バイト = 128 ビット → 22 文字） */
export function randomId(bytes = 16): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** 試行回数を数える単位。IPv6 は 1 人が /64 を丸ごと持つので、先頭 4 ブロックでまとめる */
export function clientKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const full = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return full.slice(0, 4).join(":");
}

/** 一定時間内の失敗回数による制限。記録は呼び出し元の Durable Object の SQLite に置く */
export class Throttle {
  constructor(private sql: SqlStorage, private windowMs: number, private table = "attempts") {}
  static readonly SCHEMA =
    "CREATE TABLE IF NOT EXISTS attempts (id INTEGER PRIMARY KEY AUTOINCREMENT, who TEXT NOT NULL, at INTEGER NOT NULL)";

  /** 先に 1 回分を記録して id を返す。上限に達していたら null */
  take(who: string, perClient: number, total = Infinity): number | null {
    const now = Date.now();
    this.sql.exec(`DELETE FROM ${this.table} WHERE at < ?`, now - this.windowMs);
    const all = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${this.table}`).one().n;
    const mine = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${this.table} WHERE who = ?`, who).one().n;
    if (mine >= perClient || all >= total) return null;
    return this.sql.exec<{ id: number }>(`INSERT INTO ${this.table} (who, at) VALUES (?, ?) RETURNING id`, who, now).one().id;
  }
  /** 成功した分は失敗として数えない */
  release(id: number) {
    this.sql.exec(`DELETE FROM ${this.table} WHERE id = ?`, id);
  }
  clear() {
    this.sql.exec(`DELETE FROM ${this.table}`);
  }
}
