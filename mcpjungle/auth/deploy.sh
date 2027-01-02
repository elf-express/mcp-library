#!/usr/bin/env bash
# =============================================================================
# deploy.sh — MCP 閘道「分角色存取」部署腳本(可重跑;部署本身要不要做、何時做,由 Eddie 決定)。
#
# 兩個動作,分開或一起跑都可以(nginx 與 gateway 若在不同機器,就各在該機器上跑對應動作):
#   ./deploy.sh auth-service   在「gateway 主機」(repo 在那台)把 mcp-auth 檢查服務跑起來
#   ./deploy.sh nginx          在「nginx 主機」渲染 nginx.conf.template → 安裝 → nginx -t → reload
#   ./deploy.sh all            兩個都做(nginx 與 gateway 同機才適用)
#   ./deploy.sh nginx --dry-run  只渲染並把結果印出來,不安裝、不 reload
#
# 環境變數(.env 不會自動載,要嘛 export、要嘛 docker/GitOps UI 填):
#   YOUTRACK_BASE_URL  (auth-service 用)YouTrack 位址,如 https://youtrack.example.com — 必填,缺了擋下
#   AUTH_ADMIN_LOGINS   (auth-service 用)管理員的 YouTrack login,逗號分隔 — 不設=沒人能進總入口/管理 API
#   COMPOSE_FILE       (auth-service 用)預設 compose.yaml;用 pull 映像部署就設 compose.pull.yaml
#   MCP_AUTH_HOST_PORT (auth-service 用)mcp-auth 對外 port,預設 18810(nginx 的 AUTH_UPSTREAM 要指到它)
#
#   SERVER_NAME / TLS_CERT / TLS_CERT_KEY    (nginx 用)站台網域與憑證
#   GATEWAY_UPSTREAM  (nginx 用)預設 192.168.25.100:18800
#   AUTH_UPSTREAM     (nginx 用)預設 192.168.25.100:18810
#   MCP_BACKEND_TOKEN (nginx 用)/mcp 轉發給 gateway 的後端金鑰;「留空=不轉發 Authorization」。
#                     現行公網總入口原本有一層金鑰;若那是後端在驗,請把金鑰填這裡(不要寫進 repo)。
#   NGINX_CONF_TARGET (nginx 用)預設 /etc/nginx/conf.d/mcp-auth.conf
#
# 冪等:重跑安全。nginx 動作會先備份舊檔,nginx -t 失敗就還原、不 reload。
# 憑證與金鑰一律由環境變數帶入,本腳本與 repo 都不存值。
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
TEMPLATE="$SCRIPT_DIR/nginx.conf.template"

ACTION="${1:-}"
DRY_RUN="${2:-}"

usage() {
  grep '^#' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 2
}

[ -n "$ACTION" ] || usage

render_nginx_conf() { # 印出渲染後的設定
  local server_name="${SERVER_NAME:?SERVER_NAME 未設定(nginx 網域)}"
  local tls_cert="${TLS_CERT:?TLS_CERT 未設定(nginx 憑證)}"
  local tls_key="${TLS_CERT_KEY:?TLS_CERT_KEY 未設定(nginx 私鑰)}"
  local gateway="${GATEWAY_UPSTREAM:-192.168.25.100:18800}"
  local auth="${AUTH_UPSTREAM:-192.168.25.100:18810}"
  local backend_authz authz_value
  # 後端金鑰:有值→"Bearer <金鑰>";沒值→空(nginx 對空值標頭=不轉發)
  if [ -n "${MCP_BACKEND_TOKEN:-}" ]; then backend_authz="Bearer ${MCP_BACKEND_TOKEN}"; else backend_authz=""; fi
  sed -e "s|__SERVER_NAME__|$server_name|g" \
      -e "s|__TLS_CERT__|$tls_cert|g" \
      -e "s|__TLS_CERT_KEY__|$tls_key|g" \
      -e "s|__GATEWAY_UPSTREAM__|$gateway|g" \
      -e "s|__AUTH_UPSTREAM__|$auth|g" \
      "$TEMPLATE" \
    | sed -e "s|__MCP_AUTHZ_TO_GATEWAY__|$backend_authz|g"
}

deploy_auth_service() {
  cd "$REPO_ROOT"
  : "${YOUTRACK_BASE_URL:?YOUTRACK_BASE_URL 未設定:沒有 YouTrack 位址,檢查服務只會全部拒絕,不部署}"
  if [ -z "${AUTH_ADMIN_LOGINS:-}" ]; then
    echo "警告:AUTH_ADMIN_LOGINS 未設定 → 沒人能進總入口 /mcp、管理 API 與管理頁(仍可完成部署)" >&2
  fi
  local compose_file="${COMPOSE_FILE:-compose.yaml}"
  [ -f "$compose_file" ] || { echo "錯誤:找不到 $compose_file(在 $REPO_ROOT)" >&2; exit 1; }
  docker compose -f "$compose_file" up -d --build mcp-auth
  echo "mcp-auth 已起。驗證:"
  echo "  MCP_AUTH_HOST_PORT=${MCP_AUTH_HOST_PORT:-18810} ADMIN_TOKEN=<管理員權杖> DOCS_TOKEN=… UI_TOKEN=… DB_TOKEN=… OPS_TOKEN=… \\"
  echo "  $SCRIPT_DIR/check.sh https://<對外網址>"
}

deploy_nginx() {
  local target="${NGINX_CONF_TARGET:-/etc/nginx/conf.d/mcp-auth.conf}"
  local rendered
  rendered="$(render_nginx_conf)"
  if [ "$DRY_RUN" = "--dry-run" ]; then
    printf '%s\n' "$rendered"
    echo "== dry-run:只渲染,不安裝 ==" >&2
    return 0
  fi
  command -v nginx >/dev/null || { echo "錯誤:這台機器上沒有 nginx 指令(本腳本假設 nginx 裝在主機)" >&2; exit 1; }
  [ -d "$(dirname "$target")" ] || { echo "錯誤:$(dirname "$target") 不存在" >&2; exit 1; }
  if [ -f "$target" ]; then cp "$target" "$target.bak"; echo "已備份舊檔:$target.bak"; fi
  printf '%s\n' "$rendered" > "$target"
  if nginx -t 2>&1; then
    nginx -s reload
    echo "已安裝並 reload:$target"
  else
    if [ -f "$target.bak" ]; then mv "$target.bak" "$target"; fi
    echo "錯誤:nginx -t 失敗,已還原舊檔,未 reload" >&2
    exit 1
  fi
}

case "$ACTION" in
  auth-service) deploy_auth_service ;;
  nginx)        deploy_nginx ;;
  all)         deploy_auth_service && deploy_nginx ;;
  *)           usage ;;
esac
