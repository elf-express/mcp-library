import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { TokenCache, tokenHash } from "./cache.mjs";

test("tokenHash:是 SHA-256 hex,且不等於原權杖", () => {
  const token = "perm:stub-secret-token-0001";
  const hash = tokenHash(token);
  assert.equal(hash, createHash("sha256").update(token, "utf8").digest("hex"));
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.notEqual(hash, token);
});

test("正結果過了正 TTL 就失效;負結果用較短的負 TTL", () => {
  let now = 0;
  const cache = new TokenCache({ positiveTtlMs: 300_000, negativeTtlMs: 60_000, maxEntries: 10, now: () => now });
  cache.set("h1", { ok: true, login: "a" });
  assert.equal(cache.get("h1").login, "a");
  now = 299_999;
  assert.equal(cache.get("h1").login, "a");
  now = 300_000;
  assert.equal(cache.get("h1"), null); // 過期即無,絕不回傳舊結果

  cache.set("h2", { ok: false }); // 負 TTL 60s:360_000 前有效
  assert.equal(cache.get("h2").ok, false);
  now = 359_999;
  assert.equal(cache.get("h2").ok, false);
  now = 360_000;
  assert.equal(cache.get("h2"), null);
});

test("TTL 設 0 = 不快取(每次都直打後端)", () => {
  const cache = new TokenCache({ positiveTtlMs: 0, negativeTtlMs: 0, maxEntries: 10, now: () => 0 });
  cache.set("h1", { ok: true, login: "a" });
  cache.set("h2", { ok: false });
  assert.equal(cache.get("h1"), null);
  assert.equal(cache.get("h2"), null);
});

test("逐出只發生在同一桶內:先掃過期、再依插入序;無效權杖塞爆也擠不掉有效的", () => {
  let now = 0;
  const cache = new TokenCache({ positiveTtlMs: 1000, negativeTtlMs: 1000, maxEntries: 3, now: () => now });

  // 正桶:裝滿 3 個 → 第 4 個進來擠掉最舊的正結果
  cache.set("p1", { ok: true, login: "u1" });
  cache.set("p2", { ok: true, login: "u2" });
  cache.set("p3", { ok: true, login: "u3" });
  cache.set("p4", { ok: true, login: "u4" });
  assert.equal(cache.get("p1"), null);
  assert.equal(cache.get("p4").login, "u4");
  assert.deepEqual(cache.snapshot().positive.length, 3);

  // 攻擊者用亂數權杖把負桶塞爆:正桶的有效結果一個都不掉
  for (let i = 0; i < 10; i++) cache.set(`n${i}`, { ok: false });
  assert.equal(cache.get("p2").login, "u2");
  assert.equal(cache.get("p3").login, "u3");
  assert.equal(cache.get("p4").login, "u4");
  // 負桶只有 3 格 → 亂數權杖只在負桶內互擠
  assert.deepEqual(cache.snapshot().negative.length, 3);
  assert.equal(cache.get("n0"), null);
  assert.equal(cache.get("n9").ok, false);

  // 過期掃除也只在單桶內觸發
  now = 2000; // 全過期
  cache.set("p5", { ok: true, login: "u5" }); // 正桶掃掉全部過期,只留 p5
  assert.deepEqual(cache.snapshot().positive, ["p5"]);
  assert.equal(cache.get("n9"), null);
});

test("同一 hash 結論翻面(有效→無效)時,一次只留一種結論", () => {
  const cache = new TokenCache({ positiveTtlMs: 1000, negativeTtlMs: 1000, maxEntries: 10, now: () => 0 });
  cache.set("h1", { ok: true, login: "a" });
  cache.set("h1", { ok: false }); // 例如權杖被撤銷
  assert.equal(cache.get("h1").ok, false);
  assert.deepEqual(cache.snapshot().positive, []);
  assert.deepEqual(cache.snapshot().negative, ["h1"]);
});

test("兩桶的鍵絕不存原權杖(防倒洩)", () => {
  const cache = new TokenCache({ positiveTtlMs: 1000, negativeTtlMs: 1000, maxEntries: 10, now: () => 0 });
  const token = "perm:stub-secret-token-0002";
  cache.set(tokenHash(token), { ok: true, login: "a" });
  cache.set(tokenHash("perm:stub-secret-token-0003"), { ok: false });
  const snap = cache.snapshot();
  assert.deepEqual(snap.positive, [tokenHash(token)]);
  assert.ok(!JSON.stringify(snap).includes(token));
  assert.ok(!JSON.stringify(snap).includes("perm:stub-secret-token-0003"));
});
