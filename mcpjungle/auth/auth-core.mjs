// 核心邏輯(純函式、無副作用,方便 node --test):
//   parseAuthorization / classifyUri / buildAccessMap / decideAccess
// 語意對照 nginx auth_request:服務回 2xx=放行、401/403=對應拒絕、其他(503)=錯誤→nginx 回 500,fail closed。
import fs from "node:fs";

// 合法群組名同 gen-group-configs.mjs 的 NAME_RE:英數開頭,其後英數、_、-
const GROUP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
// 群組入口的「嚴格」形狀:/v0/groups/<名>(/(mcp|sse|message))?,後面只能接 query 或 fragment(或結束)。
// 只要帶了 . 或 .. 段、重複斜線、百分比編碼、不認得的後綴 → kind:"invalid",對「所有人」一律 403
// (閘道路由不解析 ./..,靠上游剛好 404 不是本層該依賴的行為;一律拒絕才是對的)。
const STRICT_GROUP_PATH_RE = /^\/v0\/groups\/([A-Za-z0-9][A-Za-z0-9_-]*)(?:\/(?:mcp|sse|message))?(?:[?#]|$)/;

// 解析 "Authorization: Bearer <token>"(scheme 大小寫不拘)→ token;沒帶或格式不符 → null。
//   只接受 [ \t] 分隔 + 無空白 token(RFC 6750 的 Bearer 是單一 token):無巢狀量詞,不會回溯風暴。
export function parseAuthorization(header) {
  if (typeof header !== "string") return null;
  const m = /^Bearer[ \t]+(\S+)$/i.exec(header.trim());
  if (!m) return null;
  const token = m[1];
  return token.length > 0 ? token : null;
}

// 把原始 URI 分類:
//   /v0/groups/… 看起來要當群組入口 → 嚴格檢查;過了 → { kind:"group", group },不過 → { kind:"invalid" }
//   其餘(/mcp、/api/…、dashboard、空值…)→ { kind:"admin" }(非 admin 一律拒)
export function classifyUri(rawUri) {
  const uri = typeof rawUri === "string" ? rawUri : "";
  const path = uri.split(/[?#]/, 1)[0];
  if (path.includes("/v0/groups")) {
    const m = STRICT_GROUP_PATH_RE.exec(path);
    if (m) return { kind: "group", group: m[1] };
    return { kind: "invalid" };
  }
  return { kind: "admin" };
}

// 對照表(access-map.json)+ 環境覆寫 → { adminLogins:Set, gatewayGroups:Map<閘道群組, Set<YouTrack群組>> }。
//   adminLogins:AUTH_ADMIN_LOGINS 有值時「取代」檔案值(逗號分隔,方便 .env 填管理員的 login)。
//   檔案不合法直接丟錯(服務啟動即退,fail closed)。
export function buildAccessMap({ mapJson, adminLoginsEnv }) {
  let map;
  try {
    map = JSON.parse(mapJson);
  } catch (e) {
    throw new Error(`access map 不是合法 JSON:${e.message}`);
  }
  if (map === null || typeof map !== "object" || Array.isArray(map)) {
    throw new Error("access map 頂層必須是物件");
  }
  const unknown = Object.keys(map).filter((k) => k !== "adminLogins" && k !== "groupAccess");
  if (unknown.length) throw new Error(`access map 不認得的欄位:${unknown.join(", ")}`);
  if (map.groupAccess === null || typeof map.groupAccess !== "object" || Array.isArray(map.groupAccess)) {
    throw new Error("groupAccess 必須是物件");
  }
  const gatewayGroups = new Map();
  for (const [gw, ytGroups] of Object.entries(map.groupAccess)) {
    if (!GROUP_NAME_RE.test(gw)) throw new Error(`閘道群組名不合法:${gw}`);
    if (!Array.isArray(ytGroups) || !ytGroups.every((g) => typeof g === "string" && g.length > 0)) {
      throw new Error(`groupAccess.${gw} 必須是非空字串陣列`);
    }
    gatewayGroups.set(gw, new Set(ytGroups));
  }
  if (map.adminLogins !== undefined) {
    if (!Array.isArray(map.adminLogins) || !map.adminLogins.every((s) => typeof s === "string")) {
      throw new Error("adminLogins 必須是字串陣列");
    }
  }
  const envLogins = typeof adminLoginsEnv === "string"
    ? adminLoginsEnv.split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  const adminLogins = new Set(envLogins.length > 0 ? envLogins : map.adminLogins ?? []);
  return { adminLogins, gatewayGroups };
}

export function loadAccessMapFile(file, adminLoginsEnv) {
  return buildAccessMap({ mapJson: fs.readFileSync(file, "utf8"), adminLoginsEnv });
}

// 決策:200=放行、403=已驗證但無權。admin 可進全部(含群組入口);401(無/無效權杖)由 server 層處理。
// kind:"invalid"(路徑帶 ./..、重複斜線、百分比編碼等)對「所有人」一律 403 — 不存在合法使用。
export function decideAccess({ login, ytGroups, isAdmin }, target, accessMap) {
  if (target.kind === "invalid") return 403;
  if (isAdmin) return 200;
  if (target.kind === "group") {
    const allowed = accessMap.gatewayGroups.get(target.group);
    if (allowed) {
      for (const g of ytGroups) {
        if (allowed.has(g)) return 200;
      }
    }
  }
  return 403;
}
