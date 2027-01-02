// mcp-auth:MCP 閘道「分角色存取」的檢查服務,是 nginx auth_request 的後端(官方推薦的子請求鑑權模式)。
//   放行規則(對照表 access-map.json):YouTrack 群組 → 閘道群組;admin login 可進全部(含總入口/管理 API/管理頁)。
//   fail closed:YouTrack 連不上、設定不全、服務自身錯誤 → 一律 503;nginx 會把它變成 500 回給用戶端,絕不放行。
// 環境變數(都可用 .env / GitOps UI 填,不寫進 repo):
//   YOUTRACK_BASE_URL        必填才會放行(如 https://youtrack.example.com);沒設 = 所有請求 503
//   AUTH_ADMIN_LOGINS        管理員的 YouTrack login,逗號分隔;有值時取代 access-map.json 的 adminLogins
//   ACCESS_MAP_FILE          對照表路徑(預設打包內附的 access-map.json)
//   PORT                     預設 8080
//   AUTH_CACHE_TTL_SECONDS    驗證結果正快取秒數(預設 300,分鐘級)
//   AUTH_CACHE_NEG_TTL_SECONDS 無效權杖負快取秒數(預設 60)
//   AUTH_CACHE_MAX           快取筆數上限(預設 1000)
//   YOUTRACK_TIMEOUT_MS      呼叫 YouTrack 的逾時(預設 5000)
import http from "node:http";
import { fileURLToPath } from "node:url";
import { classifyUri, decideAccess, loadAccessMapFile, parseAuthorization } from "./auth-core.mjs";
import { TokenCache, tokenHash } from "./cache.mjs";
import { validateWithYouTrack } from "./youtrack.mjs";

const env = process.env;
const PORT = Number(env.PORT || 8080);
const YOUTRACK_BASE_URL = (env.YOUTRACK_BASE_URL || "").trim();
const YOUTRACK_TIMEOUT_MS = Number(env.YOUTRACK_TIMEOUT_MS || 5000);
const ACCESS_MAP_FILE = env.ACCESS_MAP_FILE || fileURLToPath(new URL("./access-map.json", import.meta.url));

// 對照表只在啟動時載入;改了檔案要重啟容器。
let accessMap;
try {
  accessMap = loadAccessMapFile(ACCESS_MAP_FILE, env.AUTH_ADMIN_LOGINS);
} catch (e) {
  console.error(`mcp-auth:access map 不合法,不啟動(fail closed):${e.message}`);
  process.exit(1);
}

const cache = new TokenCache({
  positiveTtlMs: Number(env.AUTH_CACHE_TTL_SECONDS ?? 300) * 1000,
  negativeTtlMs: Number(env.AUTH_CACHE_NEG_TTL_SECONDS ?? 60) * 1000,
  maxEntries: Number(env.AUTH_CACHE_MAX ?? 1000),
});

// log 一律過這個:剝離控制字元(含 CRLF),防 log injection;權杖本身從不進 log。
const cleanForLog = (value) => String(value).replace(/[\u0000-\u001f\u007f]/g, " ");

function log(status, { login = "-", uri = "-", cacheState = "-", reason = "-" } = {}) {
  const path = typeof uri === "string" ? cleanForLog(uri.split(/[?#]/, 1)[0]) : "-";
  const who = login === "-" ? "-" : cleanForLog(login);
  const why = reason === "-" ? "-" : cleanForLog(reason);
  console.log(`${new Date().toISOString()} ${status} login=${who} uri=${path} cache=${cacheState}${why === "-" ? "" : ` reason=${why}`}`);
}

function respond(res, status, { login = null, error = null } = {}) {
  const safeLogin = login ? cleanForLog(login) : null;
  const body = { status, ...(safeLogin ? { login: safeLogin } : {}), ...(error ? { error } : {}) };
  res.writeHead(status, {
    "Content-Type": "application/json",
    ...(status === 401 ? { "WWW-Authenticate": "Bearer" } : {}), // nginx 會把 401 的這個頭透傳給用戶端
    ...(safeLogin ? { "X-Auth-Login": safeLogin } : {}),
  });
  res.end(JSON.stringify(body));
}

async function handle(req, res) {
  if (req.method === "GET" && req.url === "/healthz") {
    return respond(res, 200, { status: "alive" });
  }

  const originalUri = req.headers["x-original-uri"] ?? req.url; // nginx 會帶 X-Original-URI;直接呼叫時退回 req.url
  const token = parseAuthorization(req.headers.authorization);
  if (!token) {
    log(401, { uri: originalUri });
    return respond(res, 401, { error: "missing bearer token" });
  }

  const hash = tokenHash(token); // 快取鍵只用雜湊,原權杖不落地、不寫 log
  let cached = cache.get(hash);
  let cacheState = cached ? "hit" : "miss";
  if (!cached) {
    if (!YOUTRACK_BASE_URL) {
      log(503, { uri: originalUri, reason: "YOUTRACK_BASE_URL 未設定" });
      return respond(res, 503, { error: "auth service is not configured" });
    }
    const result = await validateWithYouTrack({
      baseUrl: YOUTRACK_BASE_URL,
      token,
      timeoutMs: YOUTRACK_TIMEOUT_MS,
    });
    if (result.status === "error") {
      log(503, { uri: originalUri, reason: result.reason }); // 錯誤不快取:YouTrack 恢復後可立刻放行
      return respond(res, 503, { error: "auth backend unavailable" });
    }
    cached = result.status === "ok"
      ? { ok: true, login: result.login, ytGroups: result.ytGroups }
      : { ok: false };
    cache.set(hash, cached);
  }

  if (!cached.ok) {
    log(401, { uri: originalUri, cacheState });
    return respond(res, 401, { error: "invalid token" });
  }

  const isAdmin = accessMap.adminLogins.has(cached.login);
  const status = decideAccess(
    { login: cached.login, ytGroups: cached.ytGroups, isAdmin },
    classifyUri(originalUri),
    accessMap,
  );
  log(status, { login: cached.login, uri: originalUri, cacheState });
  respond(res, status, status === 200 ? { login: cached.login } : { error: "forbidden" });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    log(503, { uri: req.url, reason: `內部錯誤:${e?.message ?? e}` });
    respond(res, 503, { error: "internal error" });
  });
});
server.listen(PORT, () => {
  console.log(`mcp-auth:listening on :${PORT}, upstream YouTrack=${YOUTRACK_BASE_URL || "(未設定,全部拒絕)"}`);
});
server.on("error", (e) => {
  console.error(`mcp-auth:無法監聽 :${PORT}:${e.message}`);
  process.exit(1);
});
