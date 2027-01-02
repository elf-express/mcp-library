#!/usr/bin/env bash
# =============================================================================
# local-test.sh — 本地輕量驗證(不部署、不碰正式環境,需要 docker)。
#
# 用 stub YouTrack + stub gateway + mcp-auth + nginx:alpine 四個容器組一個「同構」邊緣堆疊:
#   curl → nginx(用正式的 nginx.conf.template 渲染)→ mcp-auth → stub YouTrack
# 跑 check.sh 全矩陣(37 案例:無權杖/無效權杖/對的身分/錯的身分),再驗:
#   ① 權杖不外流:邊緣轉發給後端的 Authorization 應為空(stub gateway 會回顯它收到什麼)
#   ② fail closed:停掉 stub YouTrack → 「新權杖」要被拒(500),快取內的結果照常(TTL 內)
# 全部在 docker network 內互通,只發佈 nginx 一個 127.0.0.1:18174(用完即拆)。
#
# 用法:cd repo 根目錄,./mcpjungle/auth/local-test.sh
#   LOCALTEST_PORT  邊緣 https port,預設 18174
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$REPO_ROOT"

PORT="${LOCALTEST_PORT:-18174}"
NET="mcp-auth-localtest"
TMP="$(mktemp -d)"
STUBS=(stub-youtrack stub-gateway mcp-auth-localtest mcp-auth-nginx-localtest)

cleanup() {
  for c in "${STUBS[@]}"; do docker rm -f "$c" >/dev/null 2>&1 || true; done
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT

echo "== 建置 mcp-auth 映像 =="
docker build -q -t mcp-auth:localtest mcpjungle/auth

echo "== 起 4 個容器(全部在 docker network 內,只有邊緣發佈到 127.0.0.1:$PORT)=="
docker network rm "$NET" >/dev/null 2>&1 || true
docker network create "$NET" >/dev/null

docker run -d --name stub-youtrack --network "$NET" \
  -v "$REPO_ROOT/mcpjungle/auth/local-test:/stubs:ro" \
  node:22-alpine node /stubs/stub-youtrack.mjs 3000 >/dev/null
docker run -d --name stub-gateway --network "$NET" \
  -v "$REPO_ROOT/mcpjungle/auth/local-test:/stubs:ro" \
  node:22-alpine node /stubs/stub-gateway.mjs 3000 >/dev/null
docker run -d --name mcp-auth-localtest --network "$NET" \
  -e YOUTRACK_BASE_URL=http://stub-youtrack:3000 \
  -e AUTH_ADMIN_LOGINS=stub-admin \
  -e AUTH_CACHE_TTL_SECONDS=300 \
  mcp-auth:localtest >/dev/null
sleep 1 # 讓 DNS 名都能解析,nginx 才起得來(upstream 名稱是啟動時解析的)

echo "== 產自簽憑證 + 渲染正式模板 =="
mkdir -p "$TMP/certs"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=localhost" \
  -keyout "$TMP/certs/localhost.key" -out "$TMP/certs/localhost.crt" 2>/dev/null
sed -e "s|__SERVER_NAME__|localhost|g" \
    -e "s|__TLS_CERT__|/etc/nginx/certs/localhost.crt|g" \
    -e "s|__TLS_CERT_KEY__|/etc/nginx/certs/localhost.key|g" \
    -e "s|__GATEWAY_UPSTREAM__|stub-gateway:3000|g" \
    -e "s|__AUTH_UPSTREAM__|mcp-auth-localtest:8080|g" \
    -e "s|__MCP_AUTHZ_TO_GATEWAY__||g" \
    mcpjungle/auth/nginx.conf.template > "$TMP/mcp-auth.conf"

docker run -d --name mcp-auth-nginx-localtest --network "$NET" \
  -p "127.0.0.1:$PORT:443" \
  -v "$TMP/mcp-auth.conf:/etc/nginx/conf.d/default.conf:ro" \
  -v "$TMP/certs:/etc/nginx/certs:ro" \
  nginx:alpine >/dev/null

echo "== 等邊緣就緒 =="
GW="https://localhost:$PORT"
for _ in $(seq 1 20); do
  [ "$(curl -sk -o /dev/null -w '%{http_code}' --max-time 2 "$GW/health" || true)" = 200 ] && break
  sleep 1
done
[ "$(curl -sk -o /dev/null -w '%{http_code}' --max-time 2 "$GW/health" || true)" = 200 ] \
  || { echo "邊緣沒起來,nginx logs:" >&2; docker logs mcp-auth-nginx-localtest >&2; exit 1; }

echo "== 跑 check.sh 全矩陣 =="
CHECK_EXIT=0
CHECK_DELAY=0.15 CHECK_INSECURE=1 GATEWAY_URL="$GW" \
ADMIN_TOKEN=tok-admin DOCS_TOKEN=tok-docs UI_TOKEN=tok-ui DB_TOKEN=tok-db OPS_TOKEN=tok-ops \
NOGROUP_TOKEN=tok-guest \
  bash "$SCRIPT_DIR/check.sh" || CHECK_EXIT=$?

echo
echo "== 權杖不外流驗證(後端收到的 Authorization 應為 null)=="
MCP_INIT='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"local-test","version":"0.0.0"}}}'
echo -n "  /v0/groups/docs/mcp 帶 tok-docs → 後端 Authorization:"
curl -sk --max-time 10 -X POST "$GW/v0/groups/docs/mcp" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H 'Authorization: Bearer tok-docs' --data "$MCP_INIT" | sed -E 's/.*"authorization":([^,}]*)[,}].*/\1/'
echo -n "  /mcp 帶 tok-admin → 後端 Authorization:"
curl -sk --max-time 10 -X POST "$GW/mcp" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H 'Authorization: Bearer tok-admin' --data "$MCP_INIT" | sed -E 's/.*"authorization":([^,}]*)[,}].*/\1/'

echo
echo "== fail closed:停掉 stub YouTrack =="
docker stop stub-youtrack >/dev/null
echo -n "  「新權杖」tok-fail 打群組入口(預期 500,nginx 把 mcp-auth 的 503 轉 500):"
curl -sk -o /dev/null -w '%{http_code}\n' --max-time 10 -X POST "$GW/v0/groups/docs/mcp" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H 'Authorization: Bearer tok-fail' --data "$MCP_INIT"
echo -n "  「快取內」tok-docs 打群組入口(TTL 內照常 200,不重打 YouTrack):"
curl -sk -o /dev/null -w '%{http_code}\n' --max-time 10 -X POST "$GW/v0/groups/docs/mcp" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H 'Authorization: Bearer tok-docs' --data "$MCP_INIT"

echo
[ "$CHECK_EXIT" -eq 0 ] && echo "local-test: check.sh 全矩陣通過" || echo "local-test: check.sh 有 FAIL"
exit "$CHECK_EXIT"
