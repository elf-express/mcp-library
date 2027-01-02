import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { buildAccessMap } from "./auth-core.mjs";

// 驗證 repo 裡真正的 access-map.json:格式必須能被服務載入(fail closed 的第一道),
// 閘道群組必須是定案那四個,且每個都對到至少一個 YouTrack 群組。
// 測試本身不寫死任何真實群組名稱(名稱都在設定檔裡,由這支測試讀進來驗結構)。
const ACCESS_MAP_FILE = fileURLToPath(new URL("./access-map.json", import.meta.url));

test("access-map.json:可載入、結構正確、定案四群組都在", () => {
  const map = buildAccessMap({ mapJson: fs.readFileSync(ACCESS_MAP_FILE, "utf8"), adminLoginsEnv: "" });
  assert.deepEqual([...map.gatewayGroups.keys()].sort(), ["db", "docs", "ops", "ui"]);
  for (const [gateway, ytGroups] of map.gatewayGroups) {
    assert.ok(ytGroups.size > 0, `群組 ${gateway} 至少要對到一個 YouTrack 群組`);
    for (const name of ytGroups) assert.match(name, /^[^"\\\r\n]+$/, `群組名含不該出現的字元:${gateway}`);
  }
  assert.equal(map.adminLogins.size, 0); // repo 預設不填管理員:值由 AUTH_ADMIN_LOGINS 環境變數帶
});

test("access-map.json:同名閘道群組不得重複列出 YouTrack 群組(對照表乾淨)", () => {
  const raw = JSON.parse(fs.readFileSync(ACCESS_MAP_FILE, "utf8"));
  for (const [gateway, list] of Object.entries(raw.groupAccess)) {
    assert.equal(new Set(list).size, list.length, `${gateway} 內有重複的 YouTrack 群組`);
  }
});
