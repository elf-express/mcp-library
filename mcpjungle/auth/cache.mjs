// 權杖驗證結果快取:鍵一律用 SHA-256 hex(絕不存原權杖),正/負結果分開 TTL。
// 正確(valid)與無效(invalid)結果放進「分開的桶」,逐出永遠只發生在同一桶內:
// 無效權杖再怎麼塞也擠不掉有效的(換隨機權杖沖刷快取無效);過期即視為沒有,絕不回傳舊結果。
// 需求:驗證結果短時間快取(分鐘級),不要每次呼叫都打 YouTrack。
import { createHash } from "node:crypto";

export function tokenHash(token) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export class TokenCache {
  // maxEntries 是「每桶」上限(正確與無效各自最多 maxEntries 筆)。
  constructor({ positiveTtlMs, negativeTtlMs, maxEntries, now = Date.now }) {
    this.positiveTtlMs = positiveTtlMs;
    this.negativeTtlMs = negativeTtlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.positives = new Map(); // hash -> { ok:true,  login, ytGroups, expiresAt }
    this.negatives = new Map(); // hash -> { ok:false, expiresAt }
  }

  // 過期即視為沒有(順手刪掉),絕不回傳過期結果。兩桶都查(一把 token 一次只會存在其中一桶)。
  get(hash) {
    for (const bucket of [this.positives, this.negatives]) {
      const entry = bucket.get(hash);
      if (!entry) continue;
      if (entry.expiresAt <= this.now()) {
        bucket.delete(hash);
        return null;
      }
      return entry;
    }
    return null;
  }

  // ok=true 用正 TTL,ok=false(無效權杖)用較短 TTL;TTL <= 0 = 不快取。
  // 結論翻面時先從另一桶移除(同一 hash 一次只留一種結論)。
  set(hash, entry) {
    const ttl = entry.ok ? this.positiveTtlMs : this.negativeTtlMs;
    if (!(ttl > 0)) return;
    const bucket = entry.ok ? this.positives : this.negatives;
    const other = entry.ok ? this.negatives : this.positives;
    other.delete(hash);
    if (!bucket.has(hash) && bucket.size >= this.maxEntries) this.evictBucket(bucket);
    bucket.set(hash, { ...entry, expiresAt: this.now() + ttl });
  }

  // 逐出只發生在單一桶內:先掃掉過期,再依插入序(FIFO)逐出最舊的。
  evictBucket(bucket) {
    const now = this.now();
    for (const [hash, entry] of bucket) {
      if (entry.expiresAt <= now) bucket.delete(hash);
    }
    while (bucket.size >= this.maxEntries) {
      bucket.delete(bucket.keys().next().value);
    }
  }

  // 測試用:把兩桶的鍵攤開檢查(鍵都是雜湊,不含原權杖)。
  snapshot() {
    return { positive: [...this.positives.keys()], negative: [...this.negatives.keys()] };
  }
}
