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
       內網 gateway(MCPJungle,<gateway 主機>:18800)
```

## 鑑權規則

| 用戶端帶什麼 | 結果 |
| --- | --- |
| 沒帶 Authorization、或權杖無效 | **401** |
| 權杖有效,但不屬於該入口對照的 YouTrack 群組(也不是管理員) | **403** |
| 路徑形跡可疑(帶 `.`/`..` 段、重複斜線、百分比編碼,如 `/v0/groups/docs/../ops/mcp`) | **403**,對所有人一樣(管理員也不放行) |
| 權杖有效、群組對得上(或帳號在管理員名單) | **2xx**,反向代理進 gateway |
| mcp-auth 出錯(YouTrack 連不上、逾時、未設定 `YOUTRACK_BASE_URL`、回應壞掉) | **500**(mcp-auth 回 503,nginx 照官方 auth_request 語意轉 500)— **fail closed,絕不放行** |

- 官方語意:[ngx_http_auth_request_module](https://nginx.org/en/docs/http/ngx_http_auth_request_module.html):
  子請求回 2xx 放行;401/403 同碼拒絕;**其他狀態碼視為錯誤**(nginx 回 500)。
- `/health` 維持免驗(雲端/監控探測,沿用原 nginx.example.conf 行為)。
- **YouTrack 權杖不會進內網**:nginx 對群組入口與管理路徑一律 `proxy_set_header Authorization ""`
  (空值=不轉發該標頭,官方 [ngx_http_proxy_module](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_set_header));
  唯獨 `/mcp` 例外 — 邊緣驗完身分後改轉發「後端金鑰」(見下)。
- 邊緣**所有**入口都掛 nginx 限流(每 IP 10r/s、burst 20),包括 dashboard/管理 API 的 `location /`:
  沒有效權杖的人換隨機權杖硬打 YouTrack 的行為,先被限流擋下來。

## 對照表:`access-map.json`(repo 設定檔)

2027-01-02 定案(擁有者確認,「閘道一人一把,你很好控制」)。**表裡沒列的 YouTrack 群組與帳號一律拒絕**;
之後改表只改這份設定檔、不改程式。

| 閘道群組 | 放行的 YouTrack 群組 |
| --- | --- |
| `docs` | **所有 `AI-` 開頭的群組**(AI-Dispatchers、AI-Designers、AI-Planners、AI-Auditors、AI-Frontend-Implementers、AI-Testers、AI-Reviewers、AI-Release-Managers、AI-Ops、AI-Backend-Implementers、AI-Database-Gatekeepers、AI-Docs-Upkeep;明列、不用前綴規則) |
| `ui` | AI-Designers、AI-Frontend-Implementers、AI-Testers、AI-Reviewers |
| `db` | AI-Backend-Implementers |
| `ops` | AI-Ops |
| (不在表上的入口,如 `claude-tools`) | 無 → 僅管理員可進 |

- 群組名稱以 YouTrack 上實際的為準(2027-01-02 查得 16 個群組,上表 12 個 `AI-*` 全部對得上,無對不上的名稱)。
  `AI-Testers`、`AI-Reviewers` 同時在 docs 與 ui 是定案表的原意,未去重。
  `AI-Database-Gatekeepers` 在 YouTrack 存在、依定案表屬 `docs`(不屬 `db`)。
- 管理員(`AUTH_ADMIN_LOGINS`,管理員的 YouTrack login 做成設定值)全部放行:管理頁、管理 API、
  總入口 `/mcp`,以及**所有群組入口**。
- 改對照表 → 改這份檔 → 重新部署(mcp-auth 掛載它,recreate 容器即可;改表只改設定檔,不改程式)。
- `AUTH_ADMIN_LOGINS`(env,逗號分隔)**取代**檔案裡的 `adminLogins` — 管理員 login 放 .env / GitOps UI,不進 git。

## 金鑰盤點(做完後,整條存取路徑上還存在的鑰匙)

本解法**不新增任何權杖或金鑰**;檢查服務 mcp-auth **自己不持有任何長期祕密**(它拿呼叫者帶來的
YouTrack 權杖向 YouTrack 查身分與群組,服務本身零金鑰、零密碼)。做完後剩下的:

| 鑰匙 | 用途 | 上線後還需要嗎 |
| --- | --- | --- |
| 每個角色自己的 **YouTrack 永久權杖**(一人一把) | 唯一憑證:進自己群組入口;管理員的那把另可進總入口/管理 API/管理頁 | 需要(這就是全部的鑰) |
| 閘道總入口**原有的那把共用金鑰**(公網 `/mcp` 現在 401 的那把) | 原本擋在公網總入口 | 邊緣改用 YouTrack 權杖檢查後,這把在邊緣**不再被檢查**(內網 gateway 實測為 dev mode,本身也不驗它)→ 應可停用;**停不停由管理員決定**,線上設定本 PR 不動。若要保險把這把「透傳」給後端,nginx 模板有 `MCP_BACKEND_TOKEN` 槽(那是既有鑰匙的透傳,不是新鑰匙;預設留空) |
| `DOCS_MCP_AUTH_TOKEN`(若有設) | gateway → docs-mcp server 之間的既有金鑰(非本次新增) | 屬內部服務間認證,與本層無關,維持原樣 |

→ 結論:YouTrack 權杖檢查上線後,存取路徑上的鑰匙從「每人 YouTrack 權杖 + 一把共用金鑰」收斂為
「每人自己的 YouTrack 權杖」;原共用金鑰可停用(由管理員決定)。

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
2. `GET /api/groups?fields=name,users(login)&$top=…&$skip=…` — 各群組成員名冊,
   [UserGroup.users 官方屬性](https://www.jetbrains.com/help/youtrack/devportal/resource-api-groups.html)
   (「All users in this group, including transitive users」),比對自己的 login 交集出所屬群組。
   **有照官方分頁**:[官方 Pagination](https://www.jetbrains.com/help/youtrack/devportal/api-concept-pagination.html)
   — 列表類資源「預設一頁最多只回 42 筆」,必須帶 `$top` 並以 `$skip` 逐頁翻,直到拿到短頁;

> Me 實體**沒有** groups 屬性(官方欄位表查過),所以不能一次查;第 2 步是官方文件支援的組合。
> 已有實測(2027-01-02,九個角色帳號):這台 YouTrack 的一般權杖讀得到自己所屬群組的成員名冊。

## 快取與安全細節

- 驗證結果有**分鐘級快取**(預設正確結果 300 秒、無效權杖 60 秒;`AUTH_CACHE_*` 可調,**上限 3600**),
  快取鍵是權杖的 SHA-256,**原權杖不落地、不寫 log、不進快取**。錯誤(YouTrack 連不上)不快取。
- 快取**分兩桶**:正確與無效結果各自獨立、逐出只發生在同桶內 — 攻擊者用亂數權杖沖刷,擠掉不了
  有效權杖的快取。
- `YOUTRACK_BASE_URL` **必須 https**,否則服務拒絕啟動(Bearer 權杖不能明文送);本地測試要開
  http 上游,須另設 `AUTH_ALLOW_INSECURE_UPSTREAM=1`。
- 回應**沒有** `X-Auth-Login` 這類標頭(login 只出現在 JSON body,UTF-8 安全),避免非 Latin-1
  登入名在 HTTP 標頭層炸掉。

## 設定值(全部用環境變數/.env 帶,不進 repo)

| 變數 | 說明 | 預設 |
| --- | --- | --- |
| `YOUTRACK_BASE_URL` | YouTrack 位址,如 `https://youtrack.example.com`,**必須 https**。不設 = 服務一律 503(fail closed) | 空 |
| `AUTH_ADMIN_LOGINS` | 管理員的 YouTrack login(逗號分隔) | 空 |
| `MCP_AUTH_HOST_PORT` | compose 發佈的對外 port(nginx 的 auth upstream 指這裡) | 18810 |
| `MCPJUNGLE_BIND_IP` / `MCP_AUTH_BIND_IP` | 發佈 port 綁的介面;預設 `127.0.0.1` = 只有同機連得到(見下「內網鎖法」) | 127.0.0.1 |
| `AUTH_CACHE_TTL_SECONDS` / `AUTH_CACHE_NEG_TTL_SECONDS` | 正/負快取秒數(上限 3600) | 300 / 60 |
| `AUTH_CACHE_MAX` | 快取筆數上限(正/負分桶,各一桶);非數字、0 或負數 → 用預設 | 1000 |
| `YOUTRACK_TIMEOUT_MS` | 呼叫 YouTrack 逾時;非數字、0 或負數 → 用預設 | 5000 |
| `AUTH_ALLOW_INSECURE_UPSTREAM` | =1 允許 http 上游(僅本地測試) | 未設 |
| `MCP_BACKEND_TOKEN` | 僅 nginx 渲染用:`/mcp` 轉發給 gateway 的後端金鑰;留空=不轉發該標頭 | 空 |

## 內網鎖法(gateway :18800 與 mcp-auth :18810 只給 nginx 主機連)

- **同機部署(預設即成)**:compose 的發佈 port 預設綁 `127.0.0.1`
  (Docker 官方 [ip:port:port 發佈語法](https://docs.docker.com/engine/network/#publish-on-a-specific-ip)),
  本機以外連不到,不必防火牆。
- **跨機部署(nginx 與閘道不同機)**:先把 `MCPJUNGLE_BIND_IP` / `MCP_AUTH_BIND_IP` 設成對外 IP
  (沒設的話 `deploy.sh auth-service`/`all` 的**跨機前置檢查**會擋下:發佈預設只綁 loopback,
  遠端 nginx 連不到,直接重跑 compose 會把線上閘道中斷);再用 Docker 官方
  [Docker and iptables — DOCKER-USER](https://docs.docker.com/engine/network/firewall-iptables/) 的做法
  放行 nginx 主機、擋掉其他來源。`./deploy.sh lockdown` 會印出完整指令(只印不執行,
  要不要套用由管理員決定;依發行版另需持久化)。印出的指令照官方文件寫,兩個關鍵:
  - DOCKER-USER 看到的封包**已經過 DNAT**,比對對外發佈埠必須用 conntrack 的 `--ctorigdstport`
    (`--dport` 比對到的是轉址後的目標,比對不到發佈埠);
  - 指令都用 `-I`(插到鏈最上面),所以**先印 DROP、再印放行** — 照印出順序執行,最終規則順序
    才會是「放行在前、DROP 在後」;DROP 那條另用 `! -s` 排除 nginx 主機,順序亂了也不會誤擋 nginx;
    官方範例最後還會在最上面插一條 `--ctstate ESTABLISHED,RELATED -j ACCEPT`(既有已建立連線繼續放行)。

## 部署(可重跑腳本;要不要部署、何時部署由管理員決定)

```bash
# ①(跨機部署必做,同機可略):nginx 與閘道不同機時,發佈 port 必須綁對外 IP(預設只綁 127.0.0.1,
#    遠端 nginx 連不到);沒設的話 deploy.sh 的跨機前置檢查會擋下,不讓重跑 compose 把閘道中斷。
#    同機部署則什麼都不用設(127.0.0.1 預設即成)。
export MCPJUNGLE_BIND_IP=<gateway 主機的對外 IP> MCP_AUTH_BIND_IP=<同上台的對外 IP>

# ② gateway 主機(repo 在那台):起 mcp-auth 檢查服務(compose.yaml / compose.pull.yaml 皆可,
#    gateway 與 mcp-auth 都沒有發布映像、一律現場 build)
YOUTRACK_BASE_URL=https://youtrack.example.com AUTH_ADMIN_LOGINS=<管理員的 YouTrack login> \
  ./mcpjungle/auth/deploy.sh auth-service

# ③ nginx 主機:渲染 nginx.conf.template → 安裝(600)→ nginx -t → reload
SERVER_NAME=mcp.example.com TLS_CERT=/etc/nginx/certs/mcp.crt TLS_CERT_KEY=/etc/nginx/certs/mcp.key \
  GATEWAY_UPSTREAM=<gateway 主機:port> AUTH_UPSTREAM=<mcp-auth 主機:port> \
  ./mcpjungle/auth/deploy.sh nginx
# 任何動作加 --dry-run(可放任何位置):只印計畫與渲染結果(後端金鑰會遮蔽),不改任何東西;
# 不認得的參數(如拼錯的 --dryrun)一律報錯結束,不會默默變成真的部署
./mcpjungle/auth/deploy.sh nginx --dry-run
./mcpjungle/auth/deploy.sh all --dry-run
```

- 渲染先寫「同目錄暫存檔」,檢查通過才搬進正式位置:必填值缺了、值不安全時,
  既有設定檔**原封不動**(不會被清成 0 位元組)。值用 bash 參數展開「逐字」代換(sed 的老問題不會有),
  寫檔前先驗過:不接受換行、雙引號、反斜線、`&`、分號、`$`、空白/Tab(`&` 在 bash 5.2+ 有
  patsub_replacement 代換風險;`;`/`$` 是 nginx 的指令與變數字元)。裝出來的設定檔(含後端金鑰時)
  權限 600,備份檔同樣處理。
- 計畫輸出**不印任何值**:`YOUTRACK_BASE_URL` 只印「已設定」、`MCP_BACKEND_TOKEN` 在 dry-run 渲染中遮蔽。
- `nginx -t` 失敗一律還原:有備份就還原、沒備份(首次部署)就移除新檔,絕不讓壞檔留在原地。
- **接手既有站台**:本檔的 zone/upstream 刻意命名 `mcpauth_*`(與舊設定常用的 `mcp`/`mcpconn`/
  `mcpjungle_gateway` 不同名),不會在 `nginx -t` 撞名;但同一個 `server_name` 只能有一個 server
  區塊 — 舊的站台設定檔要先移除,或由本檔取代(nginxWebUI:直接取代內容)。`deploy.sh nginx`
  會掃同目錄其他 `.conf`,發現同網域衝突就中止並列檔名。
- 手貼 nginxWebUI 的人:改用 repo 根目錄 `nginx.example.conf`(同構、有 ①—⑤ 標示),
  與 `nginx.conf.template` 改一邊要同步另一邊。
- 部署後客戶端設定:各角色連 `https://<網址>/v0/groups/<自己的群組>/mcp`,
  Authorization 帶自己的 YouTrack 權杖;管理員連 `/mcp`、dashboard、管理 API。

## 驗證

```bash
# 本地輕量驗證(stub YouTrack + stub gateway + 正式 nginx 模板,跑 check.sh 全矩陣 +
# 權杖不外流/fail-closed 斷言;容器名一律 mcpauth-lt- 前綴,stub 用假群組名)
./mcpjungle/auth/local-test.sh

# 對真的閘道做部署前後檢查(閘道網址與權杖用環境變數帶,權杖不寫進任何檔案)
GATEWAY_URL=https://mcp.example.com \
ADMIN_TOKEN=<管理員權杖> DOCS_TOKEN=<docs 角色權杖> UI_TOKEN=… DB_TOKEN=… OPS_TOKEN=… \
NOGROUP_TOKEN=<不在任何對照群組的有效權杖> \
  ./mcpjungle/auth/check.sh
```

- `check.sh`:每條受保護路徑用「無權杖/無效權杖/對的身分/錯的身分」各打一次,印 PASS/FAIL/SKIP 統計;
  **exit code 0=全過,1=有 FAIL**(SKIP 不影響;沒提供的權杖會 SKIP 對應案例)。
  「錯的身分」用 `CHECK_WRONG_PAIRS`(target:role 配對,預設 ui/db/ops 互打)與
  `NOGROUP_TOKEN`(有效、但不在任何對照群組的權杖)定義 — 定案表下 docs 允許全部 `AI-*` 成員,
  所以 docs 的「錯的身分」只能用無對照群組的身分測。對照表若改,同步調 `CHECK_WRONG_PAIRS`。
- 單元測試:`node --test mcpjungle/auth/*.test.mjs`(CI 的 registry job 也跑;
  覆蓋 server 全路徑 401/403/503/快取/管理員、快取分桶逐出、YouTrack 分頁與超過上限 fail closed、
  路徑解析防繞過、真實 access-map.json 的結構驗證、`AUTH_CACHE_MAX`/逾時的安全預設,
  以及 deploy.sh 煙霧測試:參數解析(拼錯擋下、--dry-run 任意位置)、值檢查、
  渲染失敗不動正式檔、lockdown 指令格式與順序、跨機前置檢查、輸出不洩值)。

## 檔案

| 檔案 | 用途 |
| --- | --- |
| `server.mjs` | 檢查服務本體(nginx auth_request 後端;`GET /healthz` 探活;可注入選項供測試) |
| `auth-core.mjs` / `cache.mjs` / `youtrack.mjs` | 核心邏輯/快取/YouTrack 客戶端(純函式,便於測試) |
| `*.test.mjs` | 單元測試(快取鍵用雜湊、fail closed、分頁、對照表驗證、URI 分類無繞過、server 全路徑) |
| `access-map.json` | YouTrack 群組 → 閘道群組對照表(repo 設定檔) |
| `nginx.conf.template` | nginx 設定模板(deploy.sh 渲染;`nginx.example.conf` 是同構的手貼版) |
| `deploy.sh` / `check.sh` / `local-test.sh` | 部署(全域 --dry-run)/檢查/本地驗證三腳本 |
| `local-test/` | stub YouTrack(stub-users.json)+ stub gateway(僅本地測試用;群組名皆為假名) |

## 已知界線(由擁有者/管理員決定)

- **部署本身**不在本 PR 範圍:交付的是腳本與設定;閘道維持外網可連(公網入口的防護是這一層的事,
  內網直連 `18800` 的鎖法見上方「內網鎖法」;本次未套用到線上)。
- `claude-tools` 不在定案對照表上 → 僅管理員可進(定案:「表裡沒列的群組與帳號一律拒絕」);
  `context7` 是 server(已在 docs/ui/db/ops 四個群組內),不是獨立入口 —
  若要給它專屬入口需另建群組,由管理員決定。
- **nginx 把 Authorization 清空後轉發**:gateway 若日後改成 MCPJungle 的 enterprise 模式
  (後端開始自驗金鑰),所有請求會被 gateway 拒絕 — 屆時需設 `MCP_BACKEND_TOKEN` 透傳後端金鑰,
  或改架構(這是刻意行為:邊緣驗完身分,內部不再收使用者的 YouTrack 權杖)。
- **管理頁(dashboard)無法用瀏覽器開**:瀏覽器無法自訂 `Authorization` 標頭,過不了這層檢查;
  管理 API 與 dashboard 只能用 curl 或其他能帶自訂標頭的指令工具操作。
