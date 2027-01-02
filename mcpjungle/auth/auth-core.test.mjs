import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAccessMap, classifyUri, decideAccess, parseAuthorization } from "./auth-core.mjs";

const MAP = buildAccessMap({
  mapJson: JSON.stringify({
    adminLogins: ["stub-file-admin"],
    groupAccess: {
      docs: ["stub-docs-team", "stub-reviewers"],
      ui: ["stub-designers"],
      "claude-tools": [],
    },
  }),
  adminLoginsEnv: "",
});

test("parseAuthorization:Bearer scheme 大小寫不拘、容忍多空白", () => {
  assert.equal(parseAuthorization("Bearer tok-1"), "tok-1");
  assert.equal(parseAuthorization("bearer   tok-1"), "tok-1");
  assert.equal(parseAuthorization("BEARER tok-1"), "tok-1");
});

test("parseAuthorization:沒帶/格式不符/空 token → null", () => {
  assert.equal(parseAuthorization(undefined), null);
  assert.equal(parseAuthorization(""), null);
  assert.equal(parseAuthorization("Basic dXNlcjpwYXNz"), null);
  assert.equal(parseAuthorization("Bearer"), null);
  assert.equal(parseAuthorization("Bearer    "), null);
  assert.equal(parseAuthorization("Bearer \t "), null);
});

test("classifyUri:合法群組入口(mcp|sse|message、無尾斜線、帶 query)", () => {
  assert.deepEqual(classifyUri("/v0/groups/docs/mcp"), { kind: "group", group: "docs" });
  assert.deepEqual(classifyUri("/v0/groups/docs/sse?x=1"), { kind: "group", group: "docs" });
  assert.deepEqual(classifyUri("/v0/groups/docs/message"), { kind: "group", group: "docs" });
  assert.deepEqual(classifyUri("/v0/groups/ops"), { kind: "group", group: "ops" });
  assert.deepEqual(classifyUri("/v0/groups/claude-tools"), { kind: "group", group: "claude-tools" });
  assert.deepEqual(classifyUri("/v0/groups/docs#frag"), { kind: "group", group: "docs" });
});

test("classifyUri:形跡可疑一律 kind=invalid(./..、重複斜線、百分比編碼、認不得的後綴)", () => {
  // ../ 穿越:不能被判成 docs 群組
  assert.deepEqual(classifyUri("/v0/groups/docs/../ops/mcp"), { kind: "invalid" });
  assert.deepEqual(classifyUri("/v0/groups/../../etc/passwd"), { kind: "invalid" });
  assert.deepEqual(classifyUri("/v0/groups/./mcp"), { kind: "invalid" });
  assert.deepEqual(classifyUri("/v0/groups/docs/../ops/mcp?x=1"), { kind: "invalid" });
  // 重複斜線(含前導)
  assert.deepEqual(classifyUri("//v0/groups/docs/mcp"), { kind: "invalid" });
  assert.deepEqual(classifyUri("/v0/groups//docs/mcp"), { kind: "invalid" });
  assert.deepEqual(classifyUri("/v0/groups/docs//mcp"), { kind: "invalid" });
  // 百分比編碼
  assert.deepEqual(classifyUri("/v0/groups/doc%73/mcp"), { kind: "invalid" });
  assert.deepEqual(classifyUri("/v0/groups/%2e%2e/ops/mcp"), { kind: "invalid" });
  // 認不得的後綴 / 空群組名 / 裸前綴
  assert.deepEqual(classifyUri("/v0/groups/docs/mcp/extra"), { kind: "invalid" });
  assert.deepEqual(classifyUri("/v0/groups/docs/other"), { kind: "invalid" });
  assert.deepEqual(classifyUri("/v0/groups/"), { kind: "invalid" });
  assert.deepEqual(classifyUri("/v0/groups"), { kind: "invalid" });
  // 群組名帶 . 或 %(本層不該有這種合法名稱)
  assert.deepEqual(classifyUri("/v0/groups/a.b/mcp"), { kind: "invalid" });
});

test("classifyUri:admin 路徑(與群組入口無關的寫法)", () => {
  assert.deepEqual(classifyUri("/mcp"), { kind: "admin" });
  assert.deepEqual(classifyUri("/mcp/nginx-en"), { kind: "admin" });
  assert.deepEqual(classifyUri("/sse"), { kind: "admin" });
  assert.deepEqual(classifyUri("/message"), { kind: "admin" });
  assert.deepEqual(classifyUri("/api/v0/servers"), { kind: "admin" });
  assert.deepEqual(classifyUri("/api/v0/tool-groups"), { kind: "admin" }); // 這是管理 API,不是群組入口
  assert.deepEqual(classifyUri("/api/dashboard/servers"), { kind: "admin" });
  assert.deepEqual(classifyUri("/"), { kind: "admin" });
  assert.deepEqual(classifyUri("/index.html"), { kind: "admin" });
  assert.deepEqual(classifyUri("/assets/app.js"), { kind: "admin" });
  assert.deepEqual(classifyUri("/health"), { kind: "admin" });
  assert.deepEqual(classifyUri(""), { kind: "admin" });
  assert.deepEqual(classifyUri(undefined), { kind: "admin" });
  assert.deepEqual(classifyUri("/v0/groupsX/docs/mcp"), { kind: "invalid" }); // 像群組入口的形狀 → 寧可錯殺(kind=invalid 全拒)不錯放
});

test("decideAccess:admin 全放行(含群組入口)", () => {
  assert.equal(
    decideAccess({ login: "stub-file-admin", ytGroups: new Set(), isAdmin: true }, classifyUri("/api/v0/servers"), MAP),
    200,
  );
  assert.equal(
    decideAccess({ login: "stub-file-admin", ytGroups: new Set(), isAdmin: true }, classifyUri("/v0/groups/docs/mcp"), MAP),
    200,
  );
});

test("decideAccess:invalid 路徑對「所有人」一律 403 — admin 也一樣", () => {
  assert.equal(
    decideAccess({ login: "stub-file-admin", ytGroups: new Set(), isAdmin: true }, classifyUri("/v0/groups/docs/../ops/mcp"), MAP),
    403,
  );
  assert.equal(
    decideAccess({ login: "stub-file-admin", ytGroups: new Set(), isAdmin: true }, classifyUri("/v0/groups/doc%73/mcp"), MAP),
    403,
  );
  assert.equal(
    decideAccess({ login: "stub-nobody", ytGroups: new Set(["stub-docs-team"]), isAdmin: false }, classifyUri("//v0/groups/docs/mcp"), MAP),
    403,
  );
});

test("decideAccess:對的 YouTrack 群組 → 200;錯的 → 403", () => {
  const designer = { login: "stub-ui", ytGroups: new Set(["stub-designers", "所有人"]), isAdmin: false };
  assert.equal(decideAccess(designer, classifyUri("/v0/groups/ui/mcp"), MAP), 200);
  assert.equal(decideAccess(designer, classifyUri("/v0/groups/docs/mcp"), MAP), 403);
  assert.equal(decideAccess(designer, classifyUri("/mcp"), MAP), 403);
  const reviewer = { login: "stub-rev", ytGroups: new Set(["stub-reviewers"]), isAdmin: false };
  assert.equal(decideAccess(reviewer, classifyUri("/v0/groups/docs/mcp"), MAP), 200);
  assert.equal(decideAccess(reviewer, classifyUri("/v0/groups/ui/mcp"), MAP), 403);
});

test("decideAccess:對照表外的群組入口、無群組成員 → 403", () => {
  const nobody = { login: "stub-nobody", ytGroups: new Set(), isAdmin: false };
  assert.equal(decideAccess(nobody, classifyUri("/v0/groups/claude-tools/mcp"), MAP), 403);
  assert.equal(decideAccess(nobody, classifyUri("/v0/groups/docs/mcp"), MAP), 403);
  // claude-tools 刻意空陣列:沒有任何 YouTrack 群組能進,只有 admin
  const someone = { login: "stub-someone", ytGroups: new Set(["stub-designers"]), isAdmin: false };
  assert.equal(decideAccess(someone, classifyUri("/v0/groups/claude-tools/mcp"), MAP), 403);
});

test("buildAccessMap:合法檔案;env 覆寫 adminLogins;未知欄位/壞格式丟錯", () => {
  assert.deepEqual([...MAP.gatewayGroups.keys()].sort(), ["claude-tools", "docs", "ui"]);
  assert.deepEqual([...MAP.adminLogins], ["stub-file-admin"]);

  const withEnv = buildAccessMap({
    mapJson: JSON.stringify({ adminLogins: ["stub-file-admin"], groupAccess: { docs: ["G1"] } }),
    adminLoginsEnv: "the-owner, alice",
  });
  assert.deepEqual([...withEnv.adminLogins], ["the-owner", "alice"]); // env 取代,不合併

  assert.throws(() => buildAccessMap({ mapJson: "{", adminLoginsEnv: "" }), /合法 JSON/);
  assert.throws(() => buildAccessMap({ mapJson: JSON.stringify({ oops: 1 }), adminLoginsEnv: "" }), /不認得的欄位/);
  assert.throws(
    () => buildAccessMap({ mapJson: JSON.stringify({ groupAccess: { "bad name": ["G1"] } }), adminLoginsEnv: "" }),
    /閘道群組名不合法/,
  );
  assert.throws(
    () => buildAccessMap({ mapJson: JSON.stringify({ groupAccess: { docs: [42] } }), adminLoginsEnv: "" }),
    /必須是非空字串陣列/,
  );
  assert.throws(
    () => buildAccessMap({
      mapJson: JSON.stringify({ adminLogins: [1], groupAccess: { docs: ["G1"] } }),
      adminLoginsEnv: "",
    }),
    /adminLogins 必須是字串陣列/,
  );
  assert.throws(
    () => buildAccessMap({ mapJson: JSON.stringify({ adminLogins: [] }), adminLoginsEnv: "" }),
    /groupAccess 必須是物件/, // groupAccess 為必填:沒有它整張對照表沒意義
  );
});
