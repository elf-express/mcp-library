import { test } from "node:test";
import assert from "node:assert/strict";
import { validateWithYouTrack } from "./youtrack.mjs";

const BASE = "https://yt.example.com";

// 假 YouTrack:依請求路徑分派(用 new URL 取出 pathname 再整串相等,不用 URL 前綴比對);
// groups 有兩頁以上時照官方 $top/$skip 分頁切片。
function fakeYouTrack({ me, groups = [], calls = [] } = {}) {
  const fetchFn = async (url, opts) => {
    calls.push({ url, authorization: opts.headers.Authorization });
    const pathname = new URL(url).pathname;
    if (pathname === "/api/users/me") {
      if (typeof me === "number") return { status: me };
      if (me instanceof Error) throw me;
      return { status: 200, json: async () => me };
    }
    if (pathname === "/api/groups") {
      if (typeof groups === "number") return { status: groups };
      if (groups instanceof Error) throw groups;
      if (Array.isArray(groups)) {
        const u = new URL(url);
        // 不帶 $top 時用官方預設 42(逼真):舊版程式沒帶 $top 就會截斷、找不到第 50 個群組的成員
        const top = Number(u.searchParams.get("$top") ?? 42);
        const skip = Number(u.searchParams.get("$skip") ?? 0);
        return { status: 200, json: async () => groups.slice(skip, skip + top) };
      }
      return { status: 200, json: async () => groups };
    }
    return { status: 404 };
  };
  return fetchFn;
}

const GROUPS = [
  { name: "stub-planners", users: [{ login: "stub-ui" }] },
  { name: "stub-docs-team", users: [{ login: "stub-docs" }] },
  { name: "所有人", users: [{ login: "stub-ui" }, { login: "stub-docs" }] },
];

test("兩段式:回 login + 依 users(login) 交集出群組;Authorization 原樣帶給 YouTrack;分頁參數照官方 $top/$skip", async () => {
  const calls = [];
  const result = await validateWithYouTrack({
    baseUrl: `${BASE}/`,
    token: "perm:tok-1",
    fetchFn: fakeYouTrack({ me: { id: "1-1", login: "stub-ui" }, groups: GROUPS, calls }),
  });
  assert.equal(result.status, "ok");
  assert.equal(result.login, "stub-ui");
  assert.deepEqual([...result.ytGroups].sort(), ["stub-planners", "所有人"]);
  assert.equal(calls[0].url, `${BASE}/api/users/me?fields=id,login`);
  assert.equal(calls[1].url, `${BASE}/api/groups?fields=name,users(login)&$top=100&$skip=0`); // 精確整串比對(不用 URL 子字串正則)
  assert.equal(calls[0].authorization, "Bearer perm:tok-1");
});

test("分頁:群組超過一頁($top)也找得到成員 — 第 50 個群組的成員不會被官方預設 42 筆截斷掉", async () => {
  const manyGroups = [];
  for (let i = 1; i <= 60; i++) {
    manyGroups.push({ name: `stub-group-${String(i).padStart(3, "0")}`, users: [] });
  }
  manyGroups[49].users = [{ login: "stub-deep" }]; // 第 50 個群組,在預設 42 筆之後
  const calls = [];
  const result = await validateWithYouTrack({
    baseUrl: BASE,
    token: "perm:tok-deep",
    fetchFn: fakeYouTrack({ me: { id: "1-1", login: "stub-deep" }, groups: manyGroups, calls }),
  });
  assert.equal(result.status, "ok");
  assert.deepEqual([...result.ytGroups], ["stub-group-050"]);
  // 舊版沒帶 $top → 伺服器只回官方預設 42 筆 → 第 50 個群組的成員會被漏掉(這個測試就是咬那個回歸)。
  // 新版帶 $top=100 → 60 筆一頁含完 → 只有一次 /api/groups 呼叫。
  assert.equal(calls.filter((c) => c.url.includes("/api/groups")).length, 1);
});

test("分頁:群組多於一頁時逐頁 ($top/$skip) 翻完,直到短頁;每一頁都帶同一把權杖", async () => {
  // 150 個群組、服務照請求的 $top=100 切頁:第 1 頁 100 筆(滿頁)、第 2 頁 50 筆(短頁=末頁)。
  // 成員放在第 150 個群組(第二頁):不翻頁就找不到 → 咬住「不帶 $top/$skip 會截斷」的回歸。
  const manyGroups = [];
  for (let i = 1; i <= 150; i++) {
    manyGroups.push({ name: `stub-page-group-${String(i).padStart(3, "0")}`, users: [] });
  }
  manyGroups[149].users = [{ login: "stub-multi" }]; // 最後一頁的成員
  const calls = [];
  const result = await validateWithYouTrack({
    baseUrl: BASE,
    token: "perm:tok-multi",
    fetchFn: fakeYouTrack({ me: { id: "1-1", login: "stub-multi" }, groups: manyGroups, calls }),
  });
  assert.equal(result.status, "ok");
  assert.deepEqual([...result.ytGroups], ["stub-page-group-150"]);
  const groupCalls = calls.filter((c) => c.url.includes("/api/groups"));
  assert.equal(groupCalls.length, 2);
  assert.equal(groupCalls[0].url, `${BASE}/api/groups?fields=name,users(login)&$top=100&$skip=0`);
  assert.equal(groupCalls[1].url, `${BASE}/api/groups?fields=name,users(login)&$top=100&$skip=100`);
  assert.ok(groupCalls.every((c) => c.authorization === "Bearer perm:tok-multi"));
});

test("上限:群組超過 MAX_SCAN(2000)筆 → error(fail closed,不回 ok 加部分名冊)", async () => {
  // 2100 個群組、服務照 $top=100 切切頁:掃到 MAX_SCAN 停(skip=0..1900 共 20 頁,每頁都滿)、
  // 沒翻到短頁 = 名冊不完整 → 必須回 error(舊版回 ok+部分結果,與檔頭「當作後端異常」的註解不符)。
  const huge = [];
  for (let i = 1; i <= 2100; i++) {
    huge.push({ name: `stub-huge-${String(i).padStart(4, "0")}`, users: [] });
  }
  huge[0].users = [{ login: "stub-member" }]; // 就算第一頁就命中成員,名冊不完整照樣 error
  const calls = [];
  const result = await validateWithYouTrack({
    baseUrl: BASE,
    token: "perm:tok-huge",
    fetchFn: fakeYouTrack({ me: { id: "1-1", login: "stub-member" }, groups: huge, calls }),
  });
  assert.equal(result.status, "error");
  assert.match(result.reason, /2000/);
  // 只掃到 MAX_SCAN 為止(20 頁),不會無限翻下去
  assert.equal(calls.filter((c) => c.url.includes("/api/groups")).length, 20);
});

test("① 回 401/403 → invalid(不視為後端錯誤)", async () => {
  for (const code of [401, 403]) {
    const result = await validateWithYouTrack({
      baseUrl: BASE,
      token: "perm:bad",
      fetchFn: fakeYouTrack({ me: code }),
    });
    assert.deepEqual(result, { status: "invalid" });
  }
});

test("fail closed:任何其他狀況 → error,絕不放行", async () => {
  const cases = [
    { me: 500 },
    { me: 404 },
    { me: { id: "1-1" } }, // 回應缺 login
    { me: 200 }, // 非 JSON
    { me: new Error("econnrefused"), groups: GROUPS },
    { me: { id: "1-1", login: "stub-ui" }, groups: 500 },
    { me: { id: "1-1", login: "stub-ui" }, groups: new Error("timeout") },
    { me: { id: "1-1", login: "stub-ui" }, groups: { weird: true } }, // 非陣列
  ];
  for (const c of cases) {
    const result = await validateWithYouTrack({ baseUrl: BASE, token: "perm:tok-1", fetchFn: fakeYouTrack(c) });
    assert.equal(result.status, "error", JSON.stringify(c));
    assert.ok(typeof result.reason === "string" && result.reason.length > 0);
  }
});

test("YOUTRACK_BASE_URL 沒設 → error(fail closed)", async () => {
  const result = await validateWithYouTrack({ baseUrl: "", token: "t", fetchFn: fakeYouTrack({}) });
  assert.equal(result.status, "error");
  assert.match(result.reason, /未設定/);
});
