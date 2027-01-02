import { test } from "node:test";
import assert from "node:assert/strict";
import { validateWithYouTrack } from "./youtrack.mjs";

const BASE = "https://yt.example.com";

// 假 fetch:依 URL 前綴與權杖回應,模擬官方兩段式 API。
function fakeYouTrack({ me, groups, calls = [] } = {}) {
  const fetchFn = async (url, opts) => {
    calls.push({ url, authorization: opts.headers.Authorization });
    if (url.startsWith(`${BASE}/api/users/me`)) {
      if (typeof me === "number") return { status: me };
      if (me instanceof Error) throw me;
      return { status: 200, json: async () => me };
    }
    if (url.startsWith(`${BASE}/api/groups`)) {
      if (typeof groups === "number") return { status: groups };
      if (groups instanceof Error) throw groups;
      return { status: 200, json: async () => groups };
    }
    return { status: 404 };
  };
  return fetchFn;
}

const GROUPS = [
  { name: "AI-Designers", users: [{ login: "stub-ui" }] },
  { name: "AI-Docs-Upkeep", users: [{ login: "stub-docs" }] },
  { name: "註冊用戶", users: [{ login: "stub-ui" }, { login: "stub-docs" }] },
];

test("兩段式:回 login + 依 users(login) 交集出群組;Authorization 原樣帶給 YouTrack", async () => {
  const calls = [];
  const result = await validateWithYouTrack({
    baseUrl: `${BASE}/`,
    token: "perm:tok-1",
    fetchFn: fakeYouTrack({ me: { id: "1-1", login: "stub-ui" }, groups: GROUPS, calls }),
  });
  assert.equal(result.status, "ok");
  assert.equal(result.login, "stub-ui");
  assert.deepEqual([...result.ytGroups].sort(), ["AI-Designers", "註冊用戶"]);
  assert.equal(calls[0].url, `${BASE}/api/users/me?fields=id,login`);
  assert.equal(calls[1].url, `${BASE}/api/groups?fields=name,users(login)`);
  assert.equal(calls[0].authorization, "Bearer perm:tok-1");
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
