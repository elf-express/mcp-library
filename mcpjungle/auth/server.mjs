// mcp-auth:MCP 閘道「分角色存取」的檢查服務,是 nginx auth_request 的後端(官方推薦的子請求鑑權模式)。
//   放行規則(對照表 access-map.json):YouTrack 群組 → 閘道群組;admin login 可進全部(含總入口/管理 API/管理頁)。
//   fail closed:YouTrack 連不上、設定不全、服務自身錯誤 → 一律 503;nginx 會把它變成 500 回給用戶端,絕不放行。
// 環境變數(都可用 .env / GitOps UI 填,不寫進 repo;startAuthServer(options) 可覆寫,供測試):
//   YOUTRACK_BASE_URL        必填才會放行,且必須是 https(否則權杖明文外送,服務拒絕啟動);
//                           本地測試的 http stub 須另設 AUTH_ALLOW_INSECURE_UPSTREAM=1
//   AUTH_ALLOW_INSECURE_UPSTREAM  =1 時允許 http 上游(僅供本地測試,勿在正式環境使用)
//   AUTH_ADMIN_LOGINS        管理員的 YouTrack login,逗號分隔;有值時取代 access-map.json 的 adminLogins
//   ACCESS_MAP_FILE         對照表路徑(預設打包內附的 access-map.json)
//   PORT                    預設 8080
//   AUTH_CACHE_TTL_SECONDS    驗證結果正快取秒數(預設 300,分鐘級;上限 3600,超過視為 3600)
//   AUTH_CACHE_NEG_TTL_SECONDS 無效權杖負快取秒數(預設 60;上限 3600)
//   AUTH_CACHE_MAX           快取筆數上限(預設 1000;正/負結果分桶,上限各一桶;非數字/0/負數 → 用預設)
//   YOUTRACK_TIMEOUT_MS      呼叫 YouTrack 的逾時(預設 5000;非數字/0/負數 → 用預設)
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { classifyUri, decideAccess, loadAccessMapFile, parseAuthorization } from "./auth-core.mjs";
import { TokenCache, tokenHash } from "./cache.mjs";
import { validateWithYouTrack } from "./youtrack.mjs";

// 快取秒數上限:驗證結論是「短時間」快取,設超大會把身分變更的生效時間拖太長 → 封頂一小時。
const MAX_CACHE_TTL_SECONDS = 3600;
const DEFAULT_MAX_ENTRIES = 1000;
const DEFAULT_TIMEOUT_MS = 5000;
// AUTH_CACHE_MAX / YOUTRACK_TIMEOUT_MS 設成非數字、0 或負數時退回安全預設:
// 0 筆快取 = 形同沒快取(每個請求都打 YouTrack);0ms 逾時 = 每次呼叫都逾時 → 都不行。
const safePositiveInt = (raw, fallback) => {
  const n = Math.trunc(Number(raw));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
};
const DEFAULT_ACCESS_MAP_FILE = fileURLToPath(new URL("./access-map.json", import.meta.url));

// log 一律過這個:剝離控制字元(含 CRLF),防 log injection;權杖本身從不進 log。
const cleanForLog = (value) => String(value).replace(/[\u0000-\u001f\u007f]/g, " ");

export function startAuthServer(options = {}) {
  const env = process.env;
  const youtrackBaseUrl = (options.youtrackBaseUrl ?? env.YOUTRACK_BASE_URL ?? "").trim();
  const allowInsecureUpstream = options.allowInsecureUpstream ?? env.AUTH_ALLOW_INSECURE_UPSTREAM === "1";
  // 權杖要送到 YouTrack:正式環境必須 https(http 會把 Bearer 權杖明文送出去)。
  if (youtrackBaseUrl && !/^https:\/\//i.test(youtrackBaseUrl) && !allowInsecureUpstream) {
    throw new Error(`YOUTRACK_BASE_URL 必須是 https 開頭(目前是 ${youtrackBaseUrl.split(":", 1)[0] || "?"});本地測試要開 http 上游請設 AUTH_ALLOW_INSECURE_UPSTREAM=1`);
  }

  // 對照表只在啟動時載入;改了檔案要重啟容器。載入失敗直接丟錯(main 會 exit 1,fail closed)。
  const accessMap = options.accessMap
    ?? loadAccessMapFile(
      options.accessMapFile ?? env.ACCESS_MAP_FILE ?? DEFAULT_ACCESS_MAP_FILE,
      options.adminLoginsEnv ?? env.AUTH_ADMIN_LOGINS,
    );

  const capTtlSeconds = (raw) => Math.max(0, Math.min(Math.trunc(raw) || 0, MAX_CACHE_TTL_SECONDS));
  const cache = new TokenCache({
    positiveTtlMs: capTtlSeconds(options.positiveTtlSeconds ?? Number(env.AUTH_CACHE_TTL_SECONDS ?? 300)) * 1000,
    negativeTtlMs: capTtlSeconds(options.negativeTtlSeconds ?? Number(env.AUTH_CACHE_NEG_TTL_SECONDS ?? 60)) * 1000,
    maxEntries: safePositiveInt(options.maxEntries ?? env.AUTH_CACHE_MAX ?? DEFAULT_MAX_ENTRIES, DEFAULT_MAX_ENTRIES),
  });
  const timeoutMs = safePositiveInt(options.timeoutMs ?? env.YOUTRACK_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
  const fetchFn = options.fetchFn ?? fetch;

  function log(status, { login = "-", uri = "-", cacheState = "-", reason = "-" } = {}) {
    const pathPart = typeof uri === "string" ? cleanForLog(uri.split(/[?#]/, 1)[0]) : "-";
    const who = login === "-" ? "-" : cleanForLog(login);
    const why = reason === "-" ? "-" : cleanForLog(reason);
    // 結構化輸出:整行是 JSON.stringify 的結果 — 換行/控制字元都被 JSON 跳脫,
    // log injection 無從發揮(JSON.stringify 的輸出也是 CodeQL log-injection 認可的 barrier)。
    console.log(JSON.stringify({
      ts: new Date().toISOString(),
      event: "authz",
      status,
      login: who,
      uri: pathPart,
      cache: cacheState,
      ...(why === "-" ? {} : { reason: why }),
    }));
  }

  function respond(res, status, { login = null, error = null } = {}) {
    // login 只放 JSON body(UTF-8);不回 X-Auth-Login 標頭 — nginx 沒用到,非 Latin-1 的
    // 登入名還會讓 writeHead 丟例外(該使用者每次都 500)。
    const body = { status, ...(login ? { login: cleanForLog(login) } : {}), ...(error ? { error } : {}) };
    res.writeHead(status, {
      "Content-Type": "application/json",
      ...(status === 401 ? { "WWW-Authenticate": "Bearer" } : {}), // nginx 會把 401 的這個頭透傳給用戶端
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
      if (!youtrackBaseUrl) {
        log(503, { uri: originalUri, reason: "YOUTRACK_BASE_URL 未設定" });
        return respond(res, 503, { error: "auth service is not configured" });
      }
      const result = await validateWithYouTrack({
        baseUrl: youtrackBaseUrl,
        token,
        timeoutMs,
        fetchFn,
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
  return { server, cache, youtrackBaseUrl, accessMap, timeoutMs };
}

const isMain = Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (isMain) {
  try {
    const { server, youtrackBaseUrl } = startAuthServer();
    const port = Number(process.env.PORT || 8080);
    server.listen(port, () => {
      console.log(`mcp-auth:listening on :${port}, upstream YouTrack=${youtrackBaseUrl || "(未設定,全部拒絕)"}`);
    });
    server.on("error", (e) => {
      console.error(`mcp-auth:無法監聽 :${port}:${e.message}`);
      process.exit(1);
    });
  } catch (e) {
    console.error(`mcp-auth:拒絕啟動(fail closed):${e.message}`);
    process.exit(1);
  }
}
