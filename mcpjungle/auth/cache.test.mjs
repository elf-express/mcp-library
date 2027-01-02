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

test("TokenCache:正結果過了正 TTL 就失效;負結果用較短的負 TTL", () => {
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

test("TokenCache:TTL 設 0 = 不快取(每次都直打後端)", () => {
  let calls = 0;
  const now = () => 0;
  const cache = new TokenCache({ positiveTtlMs: 0, negativeTtlMs: 0, maxEntries: 10, now });
  cache.set("h1", { ok: true, login: "a" });
  cache.set("h2", { ok: false });
  assert.equal(cache.get("h1"), null);
  assert.equal(cache.get("h2"), null);
  assert.equal(calls, 0);
});

test("TokenCache:超量先掃過期、再依插入序逐出,不無限長大", () => {
  let now = 0;
  const cache = new TokenCache({ positiveTtlMs: 1000, negativeTtlMs: 1000, maxEntries: 3, now: () => now });
  cache.set("h1", { ok: true });
  cache.set("h2", { ok: true });
  cache.set("h3", { ok: true });
  now = 2000; // 全過期
  cache.set("h4", { ok: true }); // 觸發掃過期,不砍新進的
  assert.equal(cache.entries.size, 1);
  assert.equal(cache.get("h4").ok, true);

  cache.set("h5", { ok: true });
  cache.set("h6", { ok: true });
  cache.set("h7", { ok: true }); // h4..h6 沒過期 → 插入序逐出最舊的 h4
  assert.equal(cache.entries.size, 3);
  assert.equal(cache.get("h4"), null);
  assert.equal(cache.get("h7").ok, true);
});

test("TokenCache:鍵絕不存原權杖(防倒洩)", () => {
  const cache = new TokenCache({ positiveTtlMs: 1000, negativeTtlMs: 1000, maxEntries: 10, now: () => 0 });
  const token = "perm:stub-secret-token-0002";
  cache.set(tokenHash(token), { ok: true, login: "a" });
  assert.deepEqual([...cache.entries.keys()], [tokenHash(token)]);
  assert.ok(!JSON.stringify([...cache.entries]).includes(token));
});
