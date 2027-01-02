#!/usr/bin/env bash
# =============================================================================
# deploy.sh — MCP 閘道「分角色存取」部署腳本(可重跑;部署本身要不要做、何時做,由管理員決定)。
#
# 動作(可分開跑;nginx 與 gateway 在不同機器時,各在該機器跑對應動作):
#   ./deploy.sh auth-service   在 gateway 主機(repo 在那台)把 mcp-auth 檢查服務起起來
#   ./deploy.sh nginx          在 nginx 主機渲染 nginx.conf.template → 安裝 → nginx -t → reload
#   ./deploy.sh lockdown       印出「鎖內網 port 只給 nginx 主機連」的做法與指令(只印不執行)
#   ./deploy.sh all            auth-service + nginx 都做
#
# 共用參數:
#   --dry-run  對「所有」動作生效:只印計畫與渲染結果,不改任何東西、不跑 docker、不 reload。
#              nginx 的 dry run 輸出會遮掉後端金鑰(不印 MCP_BACKEND_TOKEN 的值)。
#
# 環境變數(值一律由環境變數帶入,repo 不存任何位址/金鑰):
#   YOUTRACK_BASE_URL  (auth-service 用)YouTrack 位址,必須 https — 必填,缺了擋下
#   AUTH_ADMIN_LOGINS   (auth-service 用)管理員的 YouTrack login,逗號分隔 — 不設=沒人能進總入口/管理 API
#   COMPOSE_FILE       (auth-service 用)預設 compose.yaml;compose.pull.yaml 亦可
#                      (gateway 與 mcp-auth 沒有發布映像,兩種檔都採現場 build,行為一致)
#   MCP_AUTH_HOST_PORT (auth-service 用)mcp-auth 對外 port(nginx 的 AUTH_UPSTREAM 指到它)
#   MCP_AUTH_BIND_IP   (auth-service 用)compose 發佈 mcp-auth 綁的介面 IP,預設 127.0.0.1
#   MCPJUNGLE_BIND_IP  (auth-service 用)compose 發佈 gateway 綁的介面 IP,預設 127.0.0.1
#                      (Docker 官方「發佈到位址」語法 ip:port:port;跨機 nginx 請見 lockdown)
#
#   SERVER_NAME / TLS_CERT / TLS_CERT_KEY    (nginx 用)站台網域與憑證 — 必填
#   GATEWAY_UPSTREAM  (nginx 用)內網 gateway 的 host:port — 必填(不提供預設值)
#   AUTH_UPSTREAM     (nginx 用)mcp-auth 的 host:port — 必填(不提供預設值)
#   MCP_BACKEND_TOKEN (nginx 用)/mcp 轉發給 gateway 的既有後端金鑰;留空=不轉發該標頭。
#                     值只能用單行、不含引號/換行的字串(會被寫進設定檔並以 600 保護)
#   NGINX_CONF_TARGET (nginx 用)預設 /etc/nginx/conf.d/mcp-auth.conf
#   NGINX_HOST_IP     (lockdown 用)nginx 主機的 IP(從 gateway 主機看得到的位址)
#   LOCKDOWN_PORTS    (lockdown 用)要鎖的 port 清單,預設 "18800 18810"
#
# 冪等:重跑安全。nginx 動作先備份舊檔;nginx -t 失敗一律還原(有備份還原,沒備份移除新檔)、不 reload。
# 接手既有站台:本檔安裝的 zone/upstream 名稱(mcpauth_*)與舊設定(mcp/mcpconn/mcpjungle_gateway)不同名,
#   但同一個 server_name 只能有一個 server 區塊 — deploy.sh 會偵測同目錄其他 .conf 是否
#   宣告同一個 server_name,有衝突就中止並列檔名(nginxWebUI 用手貼的,請直接取代舊內容)。
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
TEMPLATE="$SCRIPT_DIR/nginx.conf.template"

ACTION="${1:-}"
EXTRA="${2:-}"
DRY_RUN=0
if [ "$EXTRA" = "--dry-run" ]; then DRY_RUN=1; fi

usage() {
  grep '^#' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 2
}

[ -n "$ACTION" ] || usage

# 渲染前先驗值:會被寫進 nginx 設定檔的值,不接受換行、雙引號、反斜線(防設定檔被搞壞)。
check_safe_value() { # check_safe_value <變數名> <值>
  local name="$1" value="$2"
  case "$value" in
    *$'\n'*|*$'\r'*) echo "錯誤:$name 含換行字元" >&2; exit 1 ;;
    *'"'*)          echo "錯誤:$name 含雙引號" >&2; exit 1 ;;
    *'\'*)          echo "錯誤:$name 含反斜線" >&2; exit 1 ;;
    *" "*)          echo "錯誤:$name 含空白(請確認是單一值)" >&2; exit 1 ;;
  esac
}

# 用 bash 參數展開做「逐字」代換(sed 的分隔字元、& 與反斜線都會出問題,不能用)。
render_nginx_conf() { # $1 = mask-secrets 時把後端金鑰遮掉(供 dry-run 印出)
  local server_name="${SERVER_NAME:?SERVER_NAME 未設定(nginx 網域)}"
  local tls_cert="${TLS_CERT:?TLS_CERT 未設定(nginx 憑證)}"
  local tls_key="${TLS_CERT_KEY:?TLS_CERT_KEY 未設定(nginx 私鑰)}"
  local gateway="${GATEWAY_UPSTREAM:?GATEWAY_UPSTREAM 未設定(內網 gateway 的 host:port)}"
  local auth="${AUTH_UPSTREAM:?AUTH_UPSTREAM 未設定(mcp-auth 的 host:port)}"
  local backend_authz content
  check_safe_value SERVER_NAME "$server_name"
  check_safe_value TLS_CERT "$tls_cert"
  check_safe_value TLS_CERT_KEY "$tls_key"
  check_safe_value GATEWAY_UPSTREAM "$gateway"
  check_safe_value AUTH_UPSTREAM "$auth"
  if [ -n "${MCP_BACKEND_TOKEN:-}" ]; then
    check_safe_value MCP_BACKEND_TOKEN "${MCP_BACKEND_TOKEN}"
    backend_authz="Bearer ${MCP_BACKEND_TOKEN}"
  else
    backend_authz=""
  fi
  content="$(cat "$TEMPLATE")"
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

deploy_auth_service() {
  cd "$REPO_ROOT"
  : "${YOUTRACK_BASE_URL:?YOUTRACK_BASE_URL 未設定:沒有 YouTrack 位址,檢查服務只會全部拒絕,不部署}"
  case "$YOUTRACK_BASE_URL" in
    https:/*) : ;;
    *) echo "錯誤:YOUTRACK_BASE_URL 必須是 https(權杖不能用明文 http 送給 YouTrack)" >&2; exit 1 ;;
  esac
  local compose_file="${COMPOSE_FILE:-compose.yaml}"
  [ -f "$compose_file" ] || { echo "錯誤:找不到 $compose_file(在 $REPO_ROOT)" >&2; exit 1; }
  echo "-- auth-service 計畫 --"
  echo "  compose 檔:$compose_file(服務:mcp-auth;gateway 與 mcp-auth 一律現場 build)"
  echo "  YOUTRACK_BASE_URL:已設定(${YOUTRACK_BASE_URL%%\?*} 這類值不印完整)"
  echo "  AUTH_ADMIN_LOGINS:$([ -n "${AUTH_ADMIN_LOGINS:-}" ] && echo 已設定 || echo 未設定 → 沒人能進總入口/管理 API)"
  echo "  發佈位址:gateway=\${MCPJUNGLE_BIND_IP:-127.0.0.1}、mcp-auth=\${MCP_AUTH_BIND_IP:-127.0.0.1}(預設只綁 loopback;跨機連線見 ./deploy.sh lockdown)"
  if [ "$DRY_RUN" = 1 ]; then
    echo "== dry-run:不執行 docker compose =="
    return 0
  fi
  docker compose -f "$compose_file" up -d --build mcp-auth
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
  command -v nginx >/dev/null || { echo "錯誤:這台機器上沒有 nginx 指令(本腳本假設 nginx 裝在主機)" >&2; exit 1; }
  [ -d "$(dirname "$target")" ] || { echo "錯誤:$(dirname "$target") 不存在" >&2; exit 1; }

  # 接手檢查:同一個 server_name 只能有一個 server 區塊;有舊檔請先移走(或 nginxWebUI 直接取代內容)
  local conflicts
  conflicts="$(find_server_name_conflicts "$target")"
  if [ -n "$conflicts" ]; then
    echo "錯誤:以下設定檔也宣告了 server_name $SERVER_NAME,會和本檔衝突(同網域只能有一個 server 區塊):" >&2
    printf '  %s\n' $conflicts >&2
    echo "請先移走或改由本檔取代,再重跑。" >&2
    exit 1
  fi

  local had_backup=0
  if [ -f "$target" ]; then cp "$target" "$target.bak"; had_backup=1; echo "已備份舊檔:$target.bak"; fi
  render_nginx_conf > "$target"
  # 裝出來的檔案含後端金鑰(或路徑),收緊權限;備份檔同樣處理
  chmod 600 "$target"
  [ "$had_backup" = 1 ] && chmod 600 "$target.bak"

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

# 內網 port 鎖法:一律「只印不執行」(交付原則:線上不套用;印出的指令由管理員評估後自行執行)
# 作法與依據:
#   ① compose 已把發佈 port 預設綁 127.0.0.1(Docker 官方 ip:port:port 發佈語法):
#      nginx 與 gateway/mcp-auth 同機時,「只有本機」連得到,不必防火牆。
#   ② nginx 在另一台時,發佈必須綁對外 IP,改用 DOCKER-USER 鏈過濾來源(Docker 官方
#      iptables 文件:使用者規則放 DOCKER-USER,不會被 Docker 蓋掉)。
lockdown() {
  local nginx_ip="${NGINX_HOST_IP:?NGINX_HOST_IP 未設定(nginx 主機的 IP)}"
  local ports="${LOCKDOWN_PORTS:-18800 18810}"
  echo "== 內網 port 鎖法(目標:只有 nginx 主機連得到 gateway 與 mcp-auth)=="
  echo "步驟 ①(同機部署,預設即成):compose 發佈預設綁 127.0.0.1(MCPJUNGLE_BIND_IP / MCP_AUTH_BIND_IP),本機以外連不到。"
  echo "步驟 ②(跨機部署):先把 compose 的 BIND_IP 設成對外 IP,再用 DOCKER-USER 鏈放行 nginx 主機、擋掉其他來源:"
  for p in $ports; do
    echo "  iptables -I DOCKER-USER -p tcp --dport $p -s $nginx_ip -j RETURN   # 先放行 nginx 主機(這條在前)"
    echo "  iptables -I DOCKER-USER -p tcp --dport $p -j DROP                   # 再擋其餘來源(DROP 排在放行後面)"
  done
  echo "  依發行版另需持久化(如 iptables-persistent);規則順序:放行在前、DROP 在後。"
  echo "  官方依據:https://docs.docker.com/network/iptables/(DOCKER-USER)、https://docs.docker.com/engine/network/#publish-on-a-specific-ip"
  echo "== 本腳本只印作法,不執行任何防火牆指令(線上要不要套用由管理員決定;本次交付不動線上)=="
}

case "$ACTION" in
  auth-service) deploy_auth_service ;;
  nginx)        deploy_nginx ;;
  lockdown)     lockdown ;;
  all)         deploy_auth_service && deploy_nginx ;;
  *)           usage ;;
esac
