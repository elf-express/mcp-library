#!/usr/bin/env bash
# =============================================================================
# deploy.sh — MCP 閘道「分角色存取」部署腳本(可重跑;部署本身要不要做、何時做,由管理員決定)。
#
# 動作(可分開跑;nginx 與 gateway 在不同機器時,各在該機器跑對應動作):
#   ./deploy.sh auth-service   在 gateway 主機(repo 在那台)把 mcp-auth 檢查服務起起來
#   ./deploy.sh nginx          在 nginx 主機渲染 nginx.conf.template → 安裝 → nginx -t → reload
#   ./deploy.sh lockdown       印出「鎖內網 port 只給 nginx 主機連」的做法與指令(只印不執行)
#   ./deploy.sh all            auth-service + nginx 都做(auth-service 失敗即停,不繼續 nginx)
#
# 共用參數:
#   --dry-run  對「所有」動作生效,可放在任何位置:只印計畫與渲染結果,不改任何東西、不跑 docker、不 reload。
#              nginx 的 dry run 輸出會遮掉後端金鑰(不印 MCP_BACKEND_TOKEN 的值)。
#   其他不認得的參數一律報錯結束(拼錯的 --dryrun 不會被當沒事而真的安裝並 reload)。
#
# 環境變數(值一律由環境變數帶入,repo 不存任何位址/金鑰):
#   YOUTRACK_BASE_URL  (auth-service 用)YouTrack 位址,必須 https — 必填,缺了擋下(值不會被印出)
#   AUTH_ADMIN_LOGINS   (auth-service 用)管理員的 YouTrack login,逗號分隔 — 不設=沒人能進總入口/管理 API
#   COMPOSE_FILE       (auth-service 用)預設 compose.yaml;compose.pull.yaml 亦可
#                      (gateway 與 mcp-auth 沒有發布映像,兩種檔都採現場 build,行為一致)
#   MCP_AUTH_HOST_PORT (auth-service 用)mcp-auth 對外 port(nginx 的 AUTH_UPSTREAM 指到它)
#   MCP_AUTH_BIND_IP   (auth-service 用)compose 發佈 mcp-auth 綁的介面 IP,預設 127.0.0.1
#   MCPJUNGLE_BIND_IP  (auth-service 用)compose 發佈 gateway 綁的介面 IP,預設 127.0.0.1
#                      (Docker 官方「發佈到位址」語法 ip:port:port)
#                      ★ 跨機檢查:nginx 與閘道不同機時,GATEWAY_UPSTREAM/AUTH_UPSTREAM 會是
#                        非 loopback 位址;此時這兩個 BIND_IP 沒設的話,auth-service/all 會先擋下
#                        (發佈預設只綁 127.0.0.1,遠端 nginx 連不到 → 重跑 compose 會把閘道中斷)。
#
#   SERVER_NAME / TLS_CERT / TLS_CERT_KEY    (nginx 用)站台網域與憑證 — 必填
#   GATEWAY_UPSTREAM  (nginx 用)內網 gateway 的 host:port — 必填(不提供預設值)
#   AUTH_UPSTREAM     (nginx 用)mcp-auth 的 host:port — 必填(不提供預設值)
#   MCP_BACKEND_TOKEN (nginx 用)/mcp 轉發給 gateway 的既有後端金鑰;留空=不轉發該標頭。
#                     值只能用單行、不含引號/換行/&/分號/$ 的字串(會被寫進設定檔並以 600 保護)
#   NGINX_CONF_TARGET (nginx 用)預設 /etc/nginx/conf.d/mcp-auth.conf
#   NGINX_HOST_IP     (lockdown 用)nginx 主機的 IP(從 gateway 主機看得到的位址)
#   LOCKDOWN_PORTS    (lockdown 用)要鎖的 port 清單,預設 "18800 18810"
#
# 冪等:重跑安全。nginx 動作先渲染到「同目錄暫存檔」,檢查通過才搬進正式位置(缺必填值/
#   值不安全時,既有設定檔原封不動);nginx -t 失敗一律還原(有備份還原,沒備份移除新檔)、不 reload。
# 接手既有站台:本檔安裝的 zone/upstream 名稱(mcpauth_*)與舊設定(mcp/mcpconn/mcpjungle_gateway)不同名,
#   但同一個 server_name 只能有一個 server 區塊 — deploy.sh 會偵測同目錄其他 .conf 是否
#   宣告同一個 server_name,有衝突就中止並列檔名(nginxWebUI 用手貼的,請直接取代舊內容)。
# =============================================================================
set -euo pipefail
# bash 5.2+ 預設開 patsub_replacement(${var/…/…} 的代換字串裡,& 會被展開成「被匹配的文字」)。
# 關掉它讓 & 保持字面(check_safe_value 另外也擋 &,雙保險)。
shopt -u patsub_replacement 2>/dev/null || true

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
TEMPLATE="$SCRIPT_DIR/nginx.conf.template"

usage() {
  # 只印檔頭的說明區塊(連續的 # 行),不要把整份內部實作註解都倒出來
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0" >&2
  exit 2
}

# 參數解析:--dry-run 可放在任何位置;第一個非 --dry-run 的參數是「動作」;
# 出現第二個動作、或任何不認得的參數 → 報錯並結束(以前拼錯 --dryrun 會被當沒事、真的安裝並 reload)。
ACTION=""
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    auth-service|nginx|lockdown|all)
      if [ -n "$ACTION" ]; then
        echo "錯誤:多餘的動作參數:$arg(一次只能做一個動作)" >&2
        usage
      fi
      ACTION="$arg"
      ;;
    *)
      echo "錯誤:不認得的參數:$arg(可用:--dry-run;動作:auth-service|nginx|lockdown|all)" >&2
      usage
      ;;
  esac
done
[ -n "$ACTION" ] || usage

# 渲染前先驗值:會被寫進 nginx 設定檔的值,只收「單行、無特殊字元」的純量。為什麼連這些也擋:
#   · &   bash 5.2+ 的 patsub_replacement 會把代換字串裡的 & 展開成「被匹配的佔位符名稱」,
#         產出錯的設定而 nginx -t 不一定查得出來(上方已 shopt -u 關掉,這裡再擋,雙保險);
#   · ;   nginx 指令分隔字元,能把 directive 切開;
#   · $   nginx 變數字元,能注入變數;
#   · 引號/反斜線/換行/空白/Tab — 弄壞單值欄位或 directive。
check_safe_value() { # check_safe_value <變數名> <值>;不安全 → return 1(訊息已印)
  local name="$1" value="$2"
  case "$value" in
    *$'\n'*|*$'\r'*) echo "錯誤:$name 含換行字元" >&2; return 1 ;;
    *'"'*)          echo "錯誤:$name 含雙引號" >&2; return 1 ;;
    *'\'*)          echo "錯誤:$name 含反斜線" >&2; return 1 ;;
    *'&'*)          echo "錯誤:$name 含 &(bash 5.2+ 代換風險,nginx 設定也不該有)" >&2; return 1 ;;
    *';'*)          echo "錯誤:$name 含分號(nginx 指令分隔字元)" >&2; return 1 ;;
    *'$'*)          echo "錯誤:$name 含 \$(nginx 變數字元)" >&2; return 1 ;;
    *" "*|*$'\t'*)  echo "錯誤:$name 含空白或 Tab(請確認是單一值)" >&2; return 1 ;;
  esac
}

# 用 bash 參數展開做「逐字」代換(sed 的分隔字元、& 與反斜線都會出問題,不能用)。
# 必填值缺了/值不安全 → return 1(呼叫端用 if ! 接住;不能 exit,否則上層來不及清暫存檔)。
render_nginx_conf() { # $1 = mask-secrets 時把後端金鑰遮掉(供 dry-run 印出)
  local server_name="${SERVER_NAME:-}" tls_cert="${TLS_CERT:-}" tls_key="${TLS_CERT_KEY:-}"
  local gateway="${GATEWAY_UPSTREAM:-}" auth="${AUTH_UPSTREAM:-}" backend_authz content
  [ -n "$server_name" ] || { echo "錯誤:SERVER_NAME 未設定(nginx 網域)" >&2; return 1; }
  [ -n "$tls_cert" ]    || { echo "錯誤:TLS_CERT 未設定(nginx 憑證)" >&2; return 1; }
  [ -n "$tls_key" ]     || { echo "錯誤:TLS_CERT_KEY 未設定(nginx 私鑰)" >&2; return 1; }
  [ -n "$gateway" ]     || { echo "錯誤:GATEWAY_UPSTREAM 未設定(內網 gateway 的 host:port)" >&2; return 1; }
  [ -n "$auth" ]        || { echo "錯誤:AUTH_UPSTREAM 未設定(mcp-auth 的 host:port)" >&2; return 1; }
  check_safe_value SERVER_NAME "$server_name" || return 1
  check_safe_value TLS_CERT "$tls_cert" || return 1
  check_safe_value TLS_CERT_KEY "$tls_key" || return 1
  check_safe_value GATEWAY_UPSTREAM "$gateway" || return 1
  check_safe_value AUTH_UPSTREAM "$auth" || return 1
  if [ -n "${MCP_BACKEND_TOKEN:-}" ]; then
    check_safe_value MCP_BACKEND_TOKEN "${MCP_BACKEND_TOKEN}" || return 1
    backend_authz="Bearer ${MCP_BACKEND_TOKEN}"
  else
    backend_authz=""
  fi
  content="$(cat "$TEMPLATE")" || { echo "錯誤:讀不到模板 $TEMPLATE" >&2; return 1; }
  content="${content//__SERVER_NAME__/$server_name}"
  content="${content//__TLS_CERT__/$tls_cert}"
  content="${content//__TLS_CERT_KEY__/$tls_key}"
  content="${content//__GATEWAY_UPSTREAM__/$gateway}"
  content="${content//__AUTH_UPSTREAM__/$auth}"
  if [ "${1:-}" = "mask-secrets" ]; then
    if [ -n "$backend_authz" ]; then
      content="${content//__MCP_AUTHZ_TO_GATEWAY__/[已遮蔽:後端金鑰已設定]}"
    else
      content="${content//__MCP_AUTHZ_TO_GATEWAY__/}"
    fi
  else
    content="${content//__MCP_AUTHZ_TO_GATEWAY__/$backend_authz}"
  fi
  printf '%s\n' "$content"
}

# 跨機前置檢查:upstream 不是本機(loopback)位址 = nginx 在別台機器。compose 的發佈 port
# 預設只綁 127.0.0.1(Docker 官方 ip:port:port 語法),遠端 nginx 連不到 → 這時重跑 compose
# 會把線上閘道中斷;所以對應的 BIND_IP 沒設就先擋下,並說明要設哪個變數。
check_cross_machine_bind() { # $1 = upstream 值; $2 = 對應 BIND_IP 變數名; $3 = upstream 變數名
  local host="${1%%:*}"
  case "$host" in
    localhost|127.*|::1|\[::1\]*) return 0 ;; # 本機位址:nginx 同機,預設綁法即成
  esac
  if [ -z "${!2:-}" ]; then
    echo "錯誤:$3=$1 不是本機位址 → nginx 在別台機器;compose 發佈 port 預設只綁 127.0.0.1," >&2
    echo "      這樣重新部署後遠端 nginx 會連不到(閘道中斷)。請先 export $2=<這台機器的對外 IP> 再重跑。" >&2
    echo "      (若 nginx 其實同機:把 $3 改回 127.0.0.1 形式,或明確 export $2=127.0.0.1 表態。)" >&2
    echo "      詳見 README「部署」第 ① 步與 ./deploy.sh lockdown。" >&2
    exit 1
  fi
}

deploy_auth_service() {
  cd "$REPO_ROOT"
  : "${YOUTRACK_BASE_URL:?YOUTRACK_BASE_URL 未設定:沒有 YouTrack 位址,檢查服務只會全部拒絕,不部署}"
  case "$YOUTRACK_BASE_URL" in
    https:/*) : ;;
    *) echo "錯誤:YOUTRACK_BASE_URL 必須是 https(權杖不能用明文 http 送給 YouTrack)" >&2; exit 1 ;;
  esac
  # 跨機檢查:upstream 有給(nginx 用)又不是 loopback → BIND_IP 必須明確設,否則擋下(見上)
  if [ -n "${GATEWAY_UPSTREAM:-}" ]; then check_cross_machine_bind "$GATEWAY_UPSTREAM" MCPJUNGLE_BIND_IP GATEWAY_UPSTREAM; fi
  if [ -n "${AUTH_UPSTREAM:-}" ]; then check_cross_machine_bind "$AUTH_UPSTREAM" MCP_AUTH_BIND_IP AUTH_UPSTREAM; fi
  local compose_file="${COMPOSE_FILE:-compose.yaml}"
  [ -f "$compose_file" ] || { echo "錯誤:找不到 $compose_file(在 $REPO_ROOT)" >&2; exit 1; }
  echo "-- auth-service 計畫 --"
  echo "  compose 檔:$compose_file(服務:mcp-auth;gateway 與 mcp-auth 一律現場 build)"
  echo "  YOUTRACK_BASE_URL:已設定(值不印出)"
  echo "  AUTH_ADMIN_LOGINS:$([ -n "${AUTH_ADMIN_LOGINS:-}" ] && echo 已設定 || echo 未設定 → 沒人能進總入口/管理 API)"
  echo "  發佈位址:gateway=\${MCPJUNGLE_BIND_IP:-127.0.0.1}、mcp-auth=\${MCP_AUTH_BIND_IP:-127.0.0.1}(預設只綁 loopback;跨機 nginx 必設 BIND_IP,見 lockdown 與 README)"
  if [ "$DRY_RUN" = 1 ]; then
    echo "== dry-run:不執行 docker compose =="
    return 0
  fi
  # compose 失敗(非零退出)→ 明確 return 1,呼叫端(all)就此停止:不繼續裝 nginx、不 reload。
  # 不能只靠 set -e:all 動作裡本函式接在 && 後面,set -e 在函式內會被暫停,
  # 失敗會被後面的 echo 蓋掉、函式照樣回 0 → nginx 照裝照 reload(就是這次要修的洞)。
  if ! docker compose -f "$compose_file" up -d --build mcp-auth; then
    echo "錯誯:docker compose 失敗(mcp-auth 沒有起來),停止後續動作" >&2
    return 1
  fi
  echo "mcp-auth 已起。驗證:"
  echo "  MCP_AUTH_HOST_PORT=${MCP_AUTH_HOST_PORT:-18810} ADMIN_TOKEN=<管理員權杖> DOCS_TOKEN=… UI_TOKEN=… DB_TOKEN=… OPS_TOKEN=… \\"
  echo "  $SCRIPT_DIR/check.sh https://<對外網址>"
}

# 同目錄裡,有沒有「別的 .conf」也宣告同一個 server_name(接手既有站台時會撞)
find_server_name_conflicts() { # $1 = target file;輸出衝突檔名(不含自己)
  local target="$1" dir f
  dir="$(dirname "$target")"
  for f in "$dir"/*.conf; do
    [ -e "$f" ] || continue
    [ "$f" = "$target" ] && continue
    # 同一行同時出現 server_name 與本站台網域 → 視為衝突(寧可誤停,由人確認)
    if grep -F "$SERVER_NAME" "$f" 2>/dev/null | grep -q "server_name"; then
      printf '%s\n' "$f"
    fi
  done
}

deploy_nginx() {
  local target="${NGINX_CONF_TARGET:-/etc/nginx/conf.d/mcp-auth.conf}"
  if [ "$DRY_RUN" = 1 ]; then
    echo "== dry-run:渲染結果(後端金鑰以遮蔽)=="
    render_nginx_conf mask-secrets
    echo "== dry-run:不安裝、不 reload;會裝到 $target =="
    return 0
  fi
  [ -d "$(dirname "$target")" ] || { echo "錯誤:$(dirname "$target") 不存在" >&2; exit 1; }

  # 渲染一律先寫「同目錄暫存檔」,成功才搬進正式位置:必填值缺了/值不安全時,
  # 原本的 nginx 設定檔原封不動(直接把渲染導向正式檔會把它清成 0 位元組且不還原)。
  local tmp
  tmp="$(mktemp "${target}.tmp.XXXXXX")" || { echo "錯誤:暫存檔建不出來(${target}.tmp.*)" >&2; exit 1; }
  if ! render_nginx_conf > "$tmp"; then
    rm -f "$tmp"
    echo "錯誤:渲染失敗(原因見上),未動 $target" >&2
    exit 1
  fi

  command -v nginx >/dev/null || { echo "錯誤:這台機器上沒有 nginx 指令(本腳本假設 nginx 裝在主機);未動 $target" >&2; rm -f "$tmp"; exit 1; }

  # 接手檢查:同一個 server_name 只能有一個 server 區塊;有舊檔請先移走(或 nginxWebUI 直接取代內容)
  local conflicts
  conflicts="$(find_server_name_conflicts "$target")"
  if [ -n "$conflicts" ]; then
    rm -f "$tmp"
    echo "錯誤:以下設定檔也宣告了 server_name $SERVER_NAME,會和本檔衝突(同網域只能有一個 server 區塊):" >&2
    printf '  %s\n' $conflicts >&2
    echo "請先移走或改由本檔取代,再重跑。" >&2
    exit 1
  fi

  local had_backup=0
  if [ -f "$target" ]; then cp "$target" "$target.bak"; had_backup=1; echo "已備份舊檔:$target.bak"; fi
  # 檢查通過才搬到正式位置;裝出來的檔案含後端金鑰(或路徑),權限 600;備份檔同樣處理
  chmod 600 "$tmp"
  mv -f "$tmp" "$target"
  if [ "$had_backup" = 1 ]; then chmod 600 "$target.bak"; fi

  if nginx -t 2>&1; then
    nginx -s reload
    echo "已安裝並 reload:$target(權限 600)"
  else
    if [ "$had_backup" = 1 ]; then
      mv "$target.bak" "$target"
      echo "錯誤:nginx -t 失敗,已還原舊檔($target),未 reload" >&2
    else
      rm -f "$target"
      echo "錯誤:nginx -t 失敗,新檔已移除(首次部署無舊檔可還原),未 reload" >&2
    fi
    exit 1
  fi
}

# 內網 port 鎖法:一律「只印不執行」(交付原則:線上不套用;印出的指令由管理員評估後自行執行)。
# 作法與依據:
#   ① compose 已把發佈 port 預設綁 127.0.0.1(Docker 官方 ip:port:port 發佈語法):
#      nginx 與 gateway/mcp-auth 同機時,「只有本機」連得到,不必防火牆。
#   ② nginx 在另一台時,發佈必須綁對外 IP,改用 DOCKER-USER 鏈過濾來源。
#      官方文件:Docker and iptables 的 DOCKER-USER 一節
#      https://docs.docker.com/engine/network/firewall-iptables/
#      關鍵兩點(指令就是照這份文件寫的):
#      · DOCKER-USER 看到的封包「已經過 DNAT」,比對對外發佈埠必須用 conntrack 的
#        --ctorigdstport(--dport 比對到的是轉址後的目標,比對不到發佈埠);
#      · -I 會把規則插到鏈的最上面 → 指令「先插 DROP、再插放行」,最終順序才是
#        放行在前、DROP 在後(兩條都用 -I 又照「放行→DROP」的順序執行,DROP 會蓋在上面)。
lockdown() {
  local nginx_ip="${NGINX_HOST_IP:?NGINX_HOST_IP 未設定(nginx 主機的 IP)}"
  local ports="${LOCKDOWN_PORTS:-18800 18810}"
  echo "== 內網 port 鎖法(目標:只有 nginx 主機連得到 gateway 與 mcp-auth)=="
  echo "步驟 ①(同機部署,預設即成):compose 發佈預設綁 127.0.0.1(MCPJUNGLE_BIND_IP / MCP_AUTH_BIND_IP),本機以外連不到。"
  echo "步驟 ②(跨機部署):先把 compose 的 BIND_IP 設成對外 IP,再把下面的 DOCKER-USER 規則套上(放行 nginx 主機、擋掉其他來源)。"
  echo "  官方依據:https://docs.docker.com/engine/network/firewall-iptables/(Docker and iptables — DOCKER-USER 一節)"
  echo "  · DOCKER-USER 在 DNAT 之後,比對發佈埠用 conntrack 的 --ctorigdstport(--dport 比對不到);"
  echo "  · -I 是插到最上面:下面每對指令照印出順序執行(先 DROP 後放行),最終順序才會是「放行在前、DROP 在後」;"
  echo "  · DROP 那條用 ! -s 排除 nginx 主機,就算順序被弄亂也不會誤擋 nginx。"
  for p in $ports; do
    echo "  # port $p:先插 DROP、再插放行(-I 後插的在上面)"
    echo "  iptables -I DOCKER-USER -p tcp -m conntrack --ctorigdstport $p ! -s $nginx_ip -j DROP"
    echo "  iptables -I DOCKER-USER -p tcp -m conntrack --ctorigdstport $p -s $nginx_ip -j ACCEPT"
  done
  echo "  # 官方範例的最後一條:放行既有已建立連線(必須排在 DROP 之前;-I 放最後執行,自然落在最上面):"
  echo "  iptables -I DOCKER-USER -p tcp -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT"
  echo "  官方提醒:conntrack 比對可能略降效能;重複執行會重複插入,套用前先用 iptables -L DOCKER-USER --line-numbers 檢查;"
  echo "  依發行版另需持久化(如 iptables-persistent)。"
  echo "== 本腳本只印作法,不執行任何防火牆指令(線上要不要套用由管理員決定;本次交付不動線上)=="
}

case "$ACTION" in
  auth-service) deploy_auth_service ;;
  nginx)        deploy_nginx ;;
  lockdown)     lockdown ;;
  all)         deploy_auth_service && deploy_nginx ;;
  *)           usage ;;
esac
