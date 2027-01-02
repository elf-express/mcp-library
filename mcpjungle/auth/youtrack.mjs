// 向 YouTrack 驗權杖:兩段式、都只用「使用者自己的權杖」查自己的資料,不動帳號/群組/成員:
//   ① GET /api/users/me?fields=id,login        → 權杖有效嗎?是誰?(官方:Me 無 groups 屬性,先拿 login)
//   ② GET /api/groups?fields=name,users(login) → UserGroup.users 為官方屬性「含遞移成員的使用者」,比對 login
// 回傳:
//   { status:"ok", login, ytGroups:Set<string> }
//   { status:"invalid" }                        → ① 回 401/403(無效/被封禁的權杖)
//   { status:"error", reason }                  → 其他任何狀況(網路錯、5xx、解析失敗);上層一律 503,fail closed
export async function validateWithYouTrack({ baseUrl, token, fetchFn = fetch, timeoutMs = 5000 }) {
  const base = String(baseUrl || "").replace(/\/+$/, "");
  if (!base) return { status: "error", reason: "YOUTRACK_BASE_URL 未設定" };

  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${token}`,
  };

  // ① 確認權杖有效,並取得 login
  let login;
  {
    const me = await requestJson(`${base}/api/users/me?fields=id,login`, { headers, fetchFn, timeoutMs });
    if (me.status === 401 || me.status === 403) return { status: "invalid" };
    if (me.status !== 200) return { status: "error", reason: me.reason ?? `/api/users/me 回 ${me.status}` };
    if (typeof me.body?.login !== "string" || me.body.login.length === 0) {
      return { status: "error", reason: "/api/users/me 回應缺 login" };
    }
    login = me.body.login;
  }

  // ② 群組成員名冊(UserGroup.users 含遞移成員),交集出自己的群組
  const groups = await requestJson(`${base}/api/groups?fields=name,users(login)`, { headers, fetchFn, timeoutMs });
  if (groups.status !== 200) {
    return { status: "error", reason: groups.reason ?? `/api/groups 回 ${groups.status}` };
  }
  if (!Array.isArray(groups.body)) return { status: "error", reason: "/api/groups 回應不是陣列" };
  const ytGroups = new Set();
  for (const group of groups.body) {
    if (group === null || typeof group !== "object" || typeof group.name !== "string") continue;
    const users = Array.isArray(group.users) ? group.users : [];
    if (users.some((u) => u && typeof u === "object" && u.login === login)) {
      ytGroups.add(group.name);
    }
  }
  return { status: "ok", login, ytGroups };
}

// fetch 包裝:帶 AbortController 逾時;非 2xx 不丟例外,把 status 帶回(200 才解析 JSON)。
async function requestJson(url, { headers, fetchFn, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetchFn(url, { headers, signal: controller.signal });
    if (resp.status !== 200) return { status: resp.status, body: null };
    let body;
    try {
      body = await resp.json();
    } catch (e) {
      return { status: 0, body: null, reason: `JSON 解析失敗:${e.message}` };
    }
    return { status: 200, body };
  } catch (e) {
    const aborted = e && (e.name === "AbortError" || e.name === "TimeoutError");
    return { status: 0, body: null, reason: aborted ? `逾時(>${timeoutMs}ms)` : `網路錯誤:${e.message}` };
  } finally {
    clearTimeout(timer);
  }
}
