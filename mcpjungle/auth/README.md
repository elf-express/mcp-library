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

## 對照表:`access-map.json`(repo 設定檔)

2027-01-02 定案(Docs upkeep 轉 Eddie,「閘道一人一把,你很好控制」)。**表裡沒列的 YouTrack 群組與帳號一律拒絕**;之後改表只改這份設定檔、不改程式。

| 閘道群組 | 放行的 YouTrack 群組 |
| --- | --- |
| `docs` | **所有 `AI-` 開頭的群組**(AI-Dispatchers、AI-Designers、AI-Planners、AI-Auditors、AI-Frontend-Implementers、AI-Testers、AI-Reviewers、AI-Release-Managers、AI-Ops、AI-Backend-Implementers、AI-Database-Gatekeepers、AI-Docs-Upkeep) |
| `ui` | AI-Designers、AI-Frontend-Implementers、AI-Testers、AI-Reviewers |
| `db` | AI-Backend-Implementers |
| `ops` | AI-Ops |
| (不在表上的入口,如 `claude-tools`) | 無 → 僅管理員可進 |

- 管理員(`AUTH_ADMIN_LOGINS`,Eddie 的 YouTrack login 做成設定值)全部放行:管理頁、管理 API、總入口 `/mcp`,以及**所有群組入口**。
- 群組名稱以 YouTrack 上實際的為準(2027-01-02 查得 16 個群組,上表 12 個 `AI-*` 全部對得上,無對不上的名稱)。
  `AI-Database-Gatekeepers` 在 YouTrack 存在、依定案表屬 `docs`(不屬 `db`)。
- 管理員可進**全部**入口(含所有群組入口)— 管理員是 superuser。
- 改對照表 → 改這份檔 → 重新部署(mcp-auth 掛載它,recreate 容器即可;改表只改設定檔,不改程式)。
- `AUTH_ADMIN_LOGINS`(env,逗號分隔)**取代**檔案裡的 `adminLogins` — Eddie 的 login 放 .env / GitOps UI,不進 git。

## 金鑰盤點(做完後,整條存取路徑上還存在的鑰匙)

本解法**不新增任何權杖或金鑰**;檢查服務 mcp-auth **自己不持有任何長期祕密**(它拿呼叫者帶來的
YouTrack 權杖向 YouTrack 查身分與群組,服務本身零金鑰、零密碼)。做完後剩下的:

| 鑰匙 | 用途 | 上線後還需要嗎 |
| --- | --- | --- |
| 每個角色自己的 **YouTrack 永久權杖**(一人一把) | 唯一憑證:進自己群組入口;Eddie 的那把另可進總入口/管理 API/管理頁 | 需要(這就是全部的鑰) |
| 閘道總入口**原有的那把共用金鑰**(公網 `/mcp` 現在 401 的那把) | 原本擋在公網總入口 | 邊緣改用 YouTrack 權杖檢查後,這把在邊緣**不再被檢查**(內網 gateway 實測為 dev mode,本身也不驗它)→ 應可停用;**停不停由 Eddie 決定**,線上設定本 PR 不動。若要保險把這把「透傳」給後端,nginx 模板有 `MCP_BACKEND_TOKEN` 槽(那是既有鑰匙的透傳,不是新鑰匙;預設留空) |
| `DOCS_MCP_AUTH_TOKEN`(若有設) | gateway → docs-mcp server 之間的既有金鑰(非本次新增) | 屬內部服務間認證,與本層無關,維持原樣 |

→ 結論:YouTrack 權杖檢查上線後,存取路徑上的鑰匙從「每人 YouTrack 權杖 + 一把共用金鑰」收斂為「每人自己的 YouTrack 權杖」;原共用金鑰可停用(由 Eddie 決定)。

## MCP 規格相容性註記

這個做法**不符合 MCP 規格**「伺服器不得接受不是發給自己的權杖」
([Specification 2025-06-18, Authorization — Access Token Privilege Restriction](https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization#access-token-privilege-restriction):
"MCP servers **MUST** only accept tokens specifically intended for themselves"):
閘道收受的是發給 YouTrack 的權杖,不是發給閘道本身的。**此設計只用於目前這套內部環境,正式對外的部署環境另訂。**
(權杖只在邊緣驗完就丟,不透傳進內網 — 這點符合規格對 token passthrough 的警告。)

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
  「錯的身分」用 `CHECK_WRONG_PAIRS`(target:role 配對,預設 ui/db/ops 互打)與
  `NOGROUP_TOKEN`(有效、但不在任何對照群組的權杖)定義 — 定案表下 docs 允許全部 `AI-*` 成員,
  所以 docs 的「錯的身分」只能用無對照群組的身分測。對照表若改,同步調 `CHECK_WRONG_PAIRS`。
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
- `claude-tools` 不在定案對照表上 → 僅管理員可進(定案:「表裡沒列的群組與帳號一律拒絕」);
  `context7` 是 server(已在 docs/ui/db/ops 四個群組內),不是獨立入口 —
  若要給它專屬入口需另建群組,Eddie 決定。
