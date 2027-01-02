import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startAuthServer } from "./server.mjs";
import { buildAccessMap } from "./auth-core.mjs";

// 測試用對照表:docs ← stub-docs-team;ui ← stub-ui-team;admin=stub-admin
const ACCESS_MAP = buildAccessMap({
  mapJson: JSON.stringify({
    adminLogins: ["stub-admin"],
    groupAccess: { docs: ["stub-docs-team"], ui: ["stub-ui-team"] },
  }),
  adminLoginsEnv: "",
});

// 假 YouTrack fetch:每把 token 對到一個人(unknown token → 401),
// groups 回「這些人會出現的群組」成員名冊(單頁就含完;分頁邏輯另有 youtrack.test.mjs 驗)。
function stubYouTrack({ users = null, calls = null } = {}) {
  const defaultUsers = {
    "perm:tok-docs": { login: "stub-docs", groups: ["stub-docs-team", "所有人"] },
    "perm:tok-admin": { login: "stub-admin", groups: ["所有人"] },
  };
  const tokenToUser = users ?? defaultUsers;
  return async (url, opts) => {
    if (Array.isArray(calls)) calls.push(url);
    const token = /^Bearer[ \t]+(\S+)$/i.exec(String(opts?.headers?.Authorization || ""))?.[1];
    const user = tokenToUser[token] ?? null;
    if (!user) return { status: 401 }; // 未知權杖 → 401(和真 YouTrack 一樣)
    if (url.includes("/api/users/me")) return { status: 200, json: async () => ({ id: "1-1", login: user.login }) };
    if (url.includes("/api/groups")) {
      const groupNames = new Set(Object.values(tokenToUser).flatMap((u) => u.groups));
      const groups = [...groupNames].map((name) => ({
        name,
        users: Object.values(tokenToUser).filter((u) => u.groups.includes(name)).map((u) => ({ login: u.login })),
      }));
      return { status: 200, json: async () => groups };
    }
    return { status: 404 };
  };
}

async function startTestServer(overrides = {}) {
  const { server, cache } = startAuthServer({
    youtrackBaseUrl: "http://127.0.0.1:9", // 測試用 http 上游:走 allowInsecureUpstream
    allowInsecureUpstream: true,
    accessMap: ACCESS_MAP,
    fetchFn: overrides.fetchFn ?? stubYouTrack(),
    ...overrides,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    server,
    cache,
    base,
    get: (path, headers) => fetch(base + path, { headers }),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("https 強制:YOUTRACK_BASE_URL 非 https 就拒絕啟動(fail closed);除非明示 allowInsecureUpstream", async () => {
  assert.throws(() => startAuthServer({ youtrackBaseUrl: "http://yt.example.com", accessMap: ACCESS_MAP }), /必須是 https/);
  const ok = startAuthServer({ youtrackBaseUrl: "http://yt.example.com", allowInsecureUpstream: true, accessMap: ACCESS_MAP, fetchFn: stubYouTrack() });
  ok.server.close(() => {}); // 未監聽的 server:用 callback 吸收 ERR_SERVER_NOT_RUNNING,不觸發 error 事件
});

test("快取秒數上限:設超大也會被壓到 3600 秒", () => {
  const { server, cache } = startAuthServer({
    youtrackBaseUrl: "https://yt.example.com",
    accessMap: ACCESS_MAP,
    positiveTtlSeconds: 999999,
    negativeTtlSeconds: 999999,
    fetchFn: stubYouTrack(),
  });
  assert.equal(cache.positiveTtlMs, 3600_000);
  assert.equal(cache.negativeTtlMs, 3600_000);
  server.close(() => {});
});

test("AUTH_CACHE_MAX / YOUTRACK_TIMEOUT_MS 非數字、0 或負數 → 退回安全預設(1000 / 5000)", () => {
  const saved = { AUTH_CACHE_MAX: process.env.AUTH_CACHE_MAX, YOUTRACK_TIMEOUT_MS: process.env.YOUTRACK_TIMEOUT_MS };
  try {
    for (const bad of ["abc", "", "0", "-5"]) {
      process.env.AUTH_CACHE_MAX = bad;
      process.env.YOUTRACK_TIMEOUT_MS = bad;
      const { server, cache, timeoutMs } = startAuthServer({
        youtrackBaseUrl: "https://yt.example.com",
        accessMap: ACCESS_MAP,
        fetchFn: stubYouTrack(),
      });
      assert.equal(cache.maxEntries, 1000, `AUTH_CACHE_MAX=${JSON.stringify(bad)} 不該被當有效值`);
      assert.equal(timeoutMs, 5000, `YOUTRACK_TIMEOUT_MS=${JSON.stringify(bad)} 不該被當有效值`);
      server.close(() => {});
    }
    // 合法值照常生效(不被預設蓋掉)
    process.env.AUTH_CACHE_MAX = "2500";
    process.env.YOUTRACK_TIMEOUT_MS = "1200";
    const ok = startAuthServer({ youtrackBaseUrl: "https://yt.example.com", accessMap: ACCESS_MAP, fetchFn: stubYouTrack() });
    assert.equal(ok.cache.maxEntries, 2500);
    assert.equal(ok.timeoutMs, 1200);
    ok.server.close(() => {});
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test("對照表不合法 → 啟動即丟錯(main 會 exit 1)", () => {
  const bad = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-auth-test-")), "bad-map.json");
  fs.writeFileSync(bad, "{ not json");
  assert.throws(() => startAuthServer({ youtrackBaseUrl: "https://yt.example.com", accessMapFile: bad }), /合法 JSON/);
});

test("401/403/200 全路徑:無權杖、無效權杖、成員、非成員、管理員、可疑路徑", async () => {
  const s = await startTestServer();
  try {
    const H = (token, uri) => ({ ...(uri ? { "X-Original-URI": uri } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) });

    assert.equal((await s.get("/healthz")).status, 200); // 探活不驗

    assert.equal((await s.get("/auth", H())).status, 401); // 無權杖
    assert.equal((await s.get("/auth", H("perm:unknown-token"))).status, 401); // 無效權杖(上游 401 → invalid → 負快取)

    assert.equal((await s.get("/auth", H("perm:tok-docs", "/v0/groups/docs/mcp"))).status, 200); // 成員進對的群組
    assert.equal((await s.get("/auth", H("perm:tok-docs", "/v0/groups/ui/mcp"))).status, 403); // 成員進錯的群組
    assert.equal((await s.get("/auth", H("perm:tok-docs", "/api/v0/servers"))).status, 403); // 非管理員進管理 API
    assert.equal((await s.get("/auth", H("perm:tok-docs", "/v0/groups/docs/../ops/mcp"))).status, 403); // 可疑路徑,成員也拒

    assert.equal((await s.get("/auth", H("perm:tok-admin", "/mcp"))).status, 200); // 管理員進總入口
    assert.equal((await s.get("/auth", H("perm:tok-admin", "/api/dashboard/servers"))).status, 200); // 管理頁 API
    assert.equal((await s.get("/auth", H("perm:tok-admin", "/v0/groups/docs/mcp"))).status, 200); // 管理員全放行
    assert.equal((await s.get("/auth", H("perm:tok-admin", "/v0/groups/doc%73/mcp"))).status, 403); // 可疑路徑,admin 也拒

    // 回應 body 的 login 是登入名;不再有 X-Auth-Login 標頭(非 Latin-1 會炸)
    const res = await s.get("/auth", H("perm:tok-docs", "/v0/groups/docs/mcp"));
    assert.equal(res.headers.get("x-auth-login"), null);
    assert.equal((await res.json()).login, "stub-docs");
  } finally {
    await s.close();
  }
});

test("fail closed(503):上游丟例外 / 上游 5xx / BASE_URL 未設;錯誤不進快取", async () => {
  const calls = [];
  let upstreamMode = "throw";
  const flaky = async (url, opts) => {
    calls.push(url);
    if (upstreamMode === "throw") throw new Error("ECONNREFUSED stub");
    if (upstreamMode === "500") return { status: 500 };
    return stubYouTrack()(url, opts);
  };
  const s = await startTestServer({ fetchFn: flaky });
  try {
    const H = { Authorization: "Bearer perm:tok-docs", "X-Original-URI": "/v0/groups/docs/mcp" };
    assert.equal((await s.get("/auth", H)).status, 503); // 上游丟例外 → fail closed
    upstreamMode = "500";
    assert.equal((await s.get("/auth", H)).status, 503); // 上游 5xx → fail closed
    upstreamMode = "ok"; // 上游恢復 → 錯誤沒有被快取,同一把權杖立刻放行
    assert.equal((await s.get("/auth", H)).status, 200);
  } finally {
    await s.close();
  }

  const unconfigured = await startTestServer({ youtrackBaseUrl: "", allowInsecureUpstream: false, fetchFn: stubYouTrack() });
  try {
    assert.equal((await unconfigured.get("/auth", { Authorization: "Bearer perm:tok-b" })).status, 503);
  } finally {
    await unconfigured.close();
  }
});

test("快取:有效與無效結果都只打一次 YouTrack;正確結果不分組入口重複使用", async () => {
  const meCalls = [];
  const counting = async (url, opts) => {
    meCalls.push(url);
    return stubYouTrack()(url, opts);
  };
  const s = await startTestServer({ fetchFn: counting });
  try {
    const H = (token, uri) => ({ Authorization: `Bearer ${token}`, "X-Original-URI": uri });
    assert.equal((await s.get("/auth", H("perm:tok-docs", "/v0/groups/docs/mcp"))).status, 200);
    assert.equal((await s.get("/auth", H("perm:tok-docs", "/v0/groups/docs/sse"))).status, 200); // 同權杖另一條路 → 快取命中
    assert.equal((await s.get("/auth", H("perm:tok-nope", "/v0/groups/docs/mcp"))).status, 401);
    assert.equal((await s.get("/auth", H("perm:tok-nope", "/v0/groups/docs/mcp"))).status, 401); // 負快取命中
    // /api/users/me 只有 3 次:tok-docs 一次(快取)、tok-nope 一次(負快取)+ 上面 fail-closed 測試無關
    assert.equal(meCalls.filter((u) => u.includes("/api/users/me")).length, 2);
  } finally {
    await s.close();
  }
});
