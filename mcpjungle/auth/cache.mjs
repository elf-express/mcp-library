// 權杖驗證結果快取:鍵一律用 SHA-256 hex(絕不存原權杖),正/負結果分開 TTL,超量先掃過期再依插入序逐出。
// 需求:驗證結果短時間快取(分鐘級),不要每次呼叫都打 YouTrack。
import { createHash } from "node:crypto";

export function tokenHash(token) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export class TokenCache {
  constructor({ positiveTtlMs, negativeTtlMs, maxEntries, now = Date.now }) {
    this.positiveTtlMs = positiveTtlMs;
    this.negativeTtlMs = negativeTtlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.entries = new Map(); // hash -> { ok, login?, ytGroups?, expiresAt }
  }

  // 過期即視為沒有(順手刪掉),絕不回傳過期結果。
  get(hash) {
    const entry = this.entries.get(hash);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(hash);
      return null;
    }
    return entry;
  }

  // ok=true 用正 TTL,ok=false(無效權杖)用較短 TTL。TTL <= 0 = 不快取。
  set(hash, entry) {
    const ttl = entry.ok ? this.positiveTtlMs : this.negativeTtlMs;
    if (!(ttl > 0)) return;
    if (!this.entries.has(hash) && this.entries.size >= this.maxEntries) this.evict();
    this.entries.set(hash, { ...entry, expiresAt: this.now() + ttl });
  }

  evict() {
    const now = this.now();
    for (const [hash, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(hash);
    }
    while (this.entries.size >= this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value);
    }
  }
}
