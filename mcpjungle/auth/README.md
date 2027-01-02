# mcp-auth — MCP 閘道分角色存取(YouTrack 權杖)

讓團隊 MCP 閘道(MCPJungle + 前面一層 nginx)按「角色」分入口:每個人只看得到自己那一組 MCP,
憑證就是各自在 YouTrack 的**永久權杖**(`Authorization: Bearer <權杖>`)。誰屬於哪些群組、
能進哪個入口,都由 repo 的對照表決定,不寫死在程式。

```
公網(HTTPS)
  └ nginx(auth_request 鑑權)
      ├─ /_mcp_auth(internal)──→ mcp-auth(本資料夾,compose 服務)──→ YouTrack REST API
      ├─ /v0/groups/<群組>/(mcp|sse|message)   → 對照表成員可進
      ├─ /mcp、/sse、/message、/api/v0、/api/dashboard、/(dashboard) → 僅管理員
      └─ /health 免驗(監控探測)
          ↓ 全部反向代理到
       內網 gateway(MCPJungle,如 192.168.25.100:18800)
```

## 鑑權規則

| 用戶端帶什麼 | 結果 |
| --- | --- |
| 沒帶 Authorization、或權杖無效 | **401** |
| 權杖有效,但不屬於該入口對照的 YouTrack 群組(也不是管理員) | **403** |
| 權杖有效、群組對得上(或帳號在管理員名單) | **2xx**,反向代理進 gateway |
| mcp-auth 出錯(YouTrack 連不上、逾時、未設定 `YOUTRACK_BASE_URL`、回應壞掉) | **500**(mcp-auth 回 503,nginx 照官方 auth_request 語意轉 500)— **fail closed,絕不放行** |

- 官方語意:[ngx_http_auth_request_module](https://nginx.org/en/docs/http/ngx_http_auth_request_module.html):
  子請求回 2xx 放行;401/403 同碼拒絕;**其他狀態碼視為錯誤**(nginx 回 500)。
- `/health` 維持免驗(雲端/監控探測,沿用原 nginx.example.conf 行為)。
- **YouTrack 權杖不會進內網**:nginx 對群組入口與管理路徑一律 `proxy_set_header Authorization ""`
  (空值=不轉發該標頭,官方 [ngx_http_proxy_module](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_set_header));
  唯獨 `/mcp` 例外 — 邊緣驗完身分後改轉發「後端金鑰」(見下)。
- 驗證結果有**分鐘級快取**(預設正確結果 300 秒、無效權杖 60 秒,`AUTH_CACHE_*` 可調),
  快取鍵是權杖的 SHA-256,**原權杖不落地、不寫 log、不進快取**。錯誤(YouTrack 連不上)不快取。

## 對照表:`access-map.json`(repo 設定檔,Eddie 定案)

```jsonc
{
  "adminLogins": [],        // 管理員的 YouTrack login(建議用 env AUTH_ADMIN_LOGINS 填,值不進 repo)
  "groupAccess": {           // 閘道群組 ← 哪些 YouTrack 群組可進
    "docs": ["AI-Docs-Upkeep", "AI-Dispatchers", "AI-Planners", "AI-Auditors", "AI-Testers", "AI-Reviewers"],
    "ui":   ["AI-Designers", "AI-Frontend-Implementers"],
    "db":   ["AI-Backend-Implementers", "AI-Database-Gatekeepers"],
    "ops":  ["AI-Ops"],
    "claude-tools": []       // 刻意空:沒有 YouTrack 群組能進,只有管理員(提案,Eddie 定案)
  }
}
```

- 群組描述來源是線上既有定義(docs=「統籌、規格草擬、規格審計、試車、PR 審查用」、ui=「前端、UIUX 用」、
  db=「後端用」、ops=「維運用」),初版對照依此提案;Eddie 定案前先當草案。
- 管理員可進**全部**入口(含所有群組入口)— 管理員是 superuser,提案待 Eddie 確認。
- 改對照表 → 改這份檔 → 重新部署(mcp-auth 掛載它,recreate 容器即可)。
- `AUTH_ADMIN_LOGINS`(env,逗號分隔)**取代**檔案裡的 `adminLogins` — 值放 .env / GitOps UI,不進 git。

## 檢查服務怎麼驗權杖(YouTrack 官方 API,兩段式、只查自己的資料)

1. `GET /api/users/me?fields=id,login` — 權杖有效嗎、是誰
   ([官方:Me](https://www.jetbrains.com/help/youtrack/devportal/operations-api-users-me.html);
   權杖帶法照[官方 permanent token](https://www.jetbrains.com/help/youtrack/devportal/authentication-with-permanent-token.html))
2. `GET /api/groups?fields=name,users(login)` — 各群組成員名冊,
   [UserGroup.users 官方屬性](https://www.jetbrains.com/help/youtrack/devportal/resource-api-groups.html)
   (「All users in this group, including transitive users」),比對自己的 login 交集出所屬群組

> Me 實體**沒有** groups 屬性(官方欄位表查過),所以不能一次查;第 2 步是官方文件支援的組合。
> 未驗證事項:一般權杖能否讀到全部群組的成員名冊,取決於該 YouTrack 站台的群組可見性 —
> 上線前請用**真權杖**跑一次 `check.sh` 驗證(見下)。

## 設定值(全部用環境變數/.env 帶,不進 repo)

| 變數 | 說明 | 預設 |
| --- | --- | --- |
| `YOUTRACK_BASE_URL` | YouTrack 位址,如 `https://youtrack.example.com`。**不設 = 服務一律 503(fail closed)** | 空 |
| `AUTH_ADMIN_LOGINS` | 管理員的 YouTrack login(逗號分隔) | 空 |
| `MCP_AUTH_HOST_PORT` | compose 發佈的對外 port(nginx 的 auth upstream 指這裡) | 18810 |
| `AUTH_CACHE_TTL_SECONDS` / `AUTH_CACHE_NEG_TTL_SECONDS` | 正/負快取秒數 | 300 / 60 |
| `AUTH_CACHE_MAX` | 快取筆數上限 | 1000 |
| `YOUTRACK_TIMEOUT_MS` | 呼叫 YouTrack 逾時 | 5000 |
| `MCP_BACKEND_TOKEN` | 僅 nginx 渲染用:`/mcp` 轉發給 gateway 的後端金鑰;留空=不轉發該標頭 | 空 |

## 部署(可重跑腳本;要不要部署、何時部署由 Eddie 決定)

```bash
# gateway 主機(repo 在那台):起 mcp-auth 檢查服務(compose.yaml 已內建該服務)
YOUTRACK_BASE_URL=https://youtrack.example.com AUTH_ADMIN_LOGINS=<Eddie 的 YouTrack login> \
  ./mcpjungle/auth/deploy.sh auth-service

# nginx 主機:渲染 nginx.conf.template → 安裝 → nginx -t → reload
SERVER_NAME=mcp.example.com TLS_CERT=/etc/nginx/certs/mcp.crt TLS_CERT_KEY=/etc/nginx/certs/mcp.key \
  ./mcpjungle/auth/deploy.sh nginx
# 想先看渲染結果:./mcpjungle/auth/deploy.sh nginx --dry-run
```

- 手貼 nginxWebUI 的人:改用 repo 根目錄 `nginx.example.conf`(同構、有 ①—⑤ 標示),
  與 `nginx.conf.template` 改一邊要同步另一邊。
- 部署後客戶端設定:各角色連 `https://<網址>/v0/groups/<自己的群組>/mcp`,
  Authorization 帶自己的 YouTrack 權杖;Eddie 連 `/mcp`、dashboard、管理 API。

## 驗證

```bash
# 本地輕量驗證(stub YouTrack + stub gateway + 正式 nginx 模板,跑 check.sh 全矩陣 + fail-closed 探測)
./mcpjungle/auth/local-test.sh

# 對真的閘道做部署前後檢查(閘道網址與權杖用環境變數帶,權杖不寫進任何檔案)
GATEWAY_URL=https://mcp.example.com \
ADMIN_TOKEN=<管理員權杖> DOCS_TOKEN=<docs 角色權杖> UI_TOKEN=… DB_TOKEN=… OPS_TOKEN=… \
  ./mcpjungle/auth/check.sh
```

- `check.sh`:每條受保護路徑用「無權杖/無效權杖/對的身分/錯的身分」各打一次,印 PASS/FAIL/SKIP 統計;
  **exit code 0=全過,1=有 FAIL**(SKIP 不影響;沒提供的權杖會 SKIP 對應案例)。
- 單元測試:`node --test mcpjungle/auth/*.test.mjs`(CI 的 registry job 也跑)。

## 檔案

| 檔案 | 用途 |
| --- | --- |
| `server.mjs` | 檢查服務本體(nginx auth_request 後端;`GET /healthz` 探活) |
| `auth-core.mjs` / `cache.mjs` / `youtrack.mjs` | 核心邏輯/快取/YouTrack 客戶端(純函式,便於測試) |
| `*.test.mjs` | 單元測試(快取鍵用雜湊、fail closed、對照表驗證、URI 分類無繞過) |
| `access-map.json` | YouTrack 群組 → 閘道群組對照表(repo 設定檔) |
| `nginx.conf.template` | nginx 設定模板(deploy.sh 渲染;`nginx.example.conf` 是同構的手貼版) |
| `deploy.sh` / `check.sh` / `local-test.sh` | 部署/檢查/本地驗證三腳本 |
| `local-test/` | stub YouTrack(stub-users.json)+ stub gateway(僅本地測試用) |

## 已知界線(請 Eddie 決定)

- **部署本身**不在本 PR 範圍:交付的是腳本與設定;閘道維持外網可連(含 `:18800` 直連 —
  這層只保護「公網 nginx 入口」,內網直連 `18800` 的鎖法(防火牆)另議)。
- `claude-tools` 提案為管理員專用;`context7` 是 server(已在 docs/ui/db/ops 四個群組內),
  不是獨立入口 — 若要給它專屬入口需另建群組,Eddie 決定。
- 對照表初版以線上群組描述對應角色,Eddie 定案後改 `access-map.json` 即可。
