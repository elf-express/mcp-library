#!/usr/bin/env bash
# =============================================================================
# local-test.sh — 本地輕量驗證(不部署、不碰正式環境,需要 docker)。
#
# 用 stub YouTrack + stub gateway + mcp-auth + nginx:alpine 四個容器組一個「同構」邊緣堆疊:
#   curl → nginx(用正式的 nginx.conf.template 渲染)→ mcp-auth → stub YouTrack
# 跑 check.sh 全矩陣(無權杖/無效權杖/對的身分/錯的身分),再驗(全部有斷言,失敗即非零結束):
#   ① 權杖不外流:邊緣轉發給後端的 Authorization 應為空(stub gateway 會回顯它收到什麼)
#   ② fail closed:停掉 stub YouTrack → 「新權杖」要被拒(500);快取內的結果照常 200(TTL 內)
# 容器/網路名一律冠 mcpauth-lt- 前綴(專屬名,rm -f 也只會刪到自己的);stub 用假群組名。
#
# 用法:cd repo 根目錄,./mcpjungle/auth/local-test.sh
#   LOCALTEST_PORT  邊緣 https port,預設 18174
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$REPO_ROOT"

PORT="${LOCALTEST_PORT:-18174}"
NET="mcpauth-lt-net"
TMP="$(mktemp -d)"
STUBS=(mcpauth-lt-yt mcpauth-lt-gw mcpauth-lt-auth mcpauth-lt-nginx)
PROBE_FAIL=0

cleanup() {
  local c
  for c in "${STUBS[@]}"; do docker rm -f "$c" >/dev/null 2>&1 || true; done
  docker network rm "$NET" >/dev/null 2>&1 || true
  docker rmi mcp-auth:localtest >/dev/null 2>&1 || true # 測試映像不留(重建很快,也免得佔空間)
  rm -rf "$TMP"
}
trap cleanup EXIT

expect_eq() { # expect_eq <實際> <預期> <說明>;不符就把 PROBE_FAIL 累加,最後以非零結束
  if [ "$1" = "$2" ]; then
    echo "  PASS got=$1 expected=$2  $3"
  else
    echo "  FAIL got=$1 expected=$2  $3"
    PROBE_FAIL=$((PROBE_FAIL+1))
  fi
}

expect_contains() { # expect_contains < haystack 檔案> <needle> <說明>
  if grep -qF "$2" "$1"; then
    echo "  PASS 含「$2」 $3"
  else
    echo "  FAIL 不含「$2」 $3"
    PROBE_FAIL=$((PROBE_FAIL+1))
  fi
}

echo "== 建置 mcp-auth 映像 =="
docker build -q -t mcp-auth:localtest mcpjungle/auth

echo "== 起 4 個容器(全部在 docker network 內,只有邊緣發佈到 127.0.0.1:$PORT)=="
docker network rm "$NET" >/dev/null 2>&1 || true
docker network create "$NET" >/dev/null

docker run -d --name mcpauth-lt-yt --network "$NET" \
  -v "$REPO_ROOT/mcpjungle/auth/local-test:/stubs:ro" \
  node:22-alpine node /stubs/stub-youtrack.mjs 3000 >/dev/null
docker run -d --name mcpauth-lt-gw --network "$NET" \
  -v "$REPO_ROOT/mcpjungle/auth/local-test:/stubs:ro" \
  node:22-alpine node /stubs/stub-gateway.mjs 3000 >/dev/null

# 測試用對照表:假群組名(與 stub 一致),掛進容器覆蓋映像內附的正式對照表
cat > "$TMP/access-map.lt.json" <<'EOF'
{
  "adminLogins": [],
  "groupAccess": {
    "docs": ["stub-core-team"],
    "ui": ["stub-ui-team"],
    "db": ["stub-db-team"],
    "ops": ["stub-ops-team"]
  }
}
EOF
docker run -d --name mcpauth-lt-auth --network "$NET" \
  -e YOUTRACK_BASE_URL=http://mcpauth-lt-yt:3000 \
  -e AUTH_ALLOW_INSECURE_UPSTREAM=1 \
  -e AUTH_ADMIN_LOGINS=stub-admin \
  -e AUTH_CACHE_TTL_SECONDS=300 \
  -e ACCESS_MAP_FILE=/app/access-map.lt.json \
  -v "$TMP/access-map.lt.json:/app/access-map.lt.json:ro" \
  mcp-auth:localtest >/dev/null
sleep 1 # 讓 DNS 名都能解析,nginx 才起得來(upstream 名稱是啟動時解析的)

echo "== 產自簽憑證 + 渲染正式模板 =="
mkdir -p "$TMP/certs"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=localhost" \
  -keyout "$TMP/certs/localhost.key" -out "$TMP/certs/localhost.crt" 2>/dev/null
# 用 bash 參數展開做逐字代換(同 deploy.sh 的安全渲染,值含特殊字元也不會壞)
CONTENT="$(cat mcpjungle/auth/nginx.conf.template)"
CONTENT="${CONTENT//__SERVER_NAME__/localhost}"
CONTENT="${CONTENT//__TLS_CERT__//etc/nginx/certs/localhost.crt}"
CONTENT="${CONTENT//__TLS_CERT_KEY__//etc/nginx/certs/localhost.key}"
CONTENT="${CONTENT//__GATEWAY_UPSTREAM__/mcpauth-lt-gw:3000}"
CONTENT="${CONTENT//__AUTH_UPSTREAM__/mcpauth-lt-auth:8080}"
CONTENT="${CONTENT//__MCP_AUTHZ_TO_GATEWAY__/}"
printf '%s\n' "$CONTENT" > "$TMP/mcp-auth.conf"

docker run -d --name mcpauth-lt-nginx --network "$NET" \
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
  || { echo "邊緣沒起來,nginx logs:" >&2; docker logs mcpauth-lt-nginx >&2; exit 1; }

echo "== 跑 check.sh 全矩陣 =="
CHECK_EXIT=0
CHECK_DELAY=0.15 CHECK_INSECURE=1 GATEWAY_URL="$GW" \
ADMIN_TOKEN=tok-admin DOCS_TOKEN=tok-docs UI_TOKEN=tok-ui DB_TOKEN=tok-db OPS_TOKEN=tok-ops \
NOGROUP_TOKEN=tok-guest \
  bash "$SCRIPT_DIR/check.sh" || CHECK_EXIT=$?

MCP_INIT='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"local-test","version":"0.0.0"}}}'
POST=(--max-time 10 -X POST -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream')

echo
echo "== 權杖不外流(後端收到的 Authorization 應為 null)=="
curl -sk "${POST[@]}" "$GW/v0/groups/docs/mcp" -H 'Authorization: Bearer tok-docs' \
  --data "$MCP_INIT" > "$TMP/leak-docs.json"
expect_contains "$TMP/leak-docs.json" '"authorization":null' "群組入口 tok-docs → 後端 Authorization=null"
curl -sk "${POST[@]}" "$GW/mcp" -H 'Authorization: Bearer tok-admin' \
  --data "$MCP_INIT" > "$TMP/leak-admin.json"
expect_contains "$TMP/leak-admin.json" '"authorization":null' "總入口 tok-admin → 後端 Authorization=null(未設 MCP_BACKEND_TOKEN)"

echo "== fail closed:停掉 stub YouTrack =="
docker stop mcpauth-lt-yt >/dev/null
expect_eq "$(curl -sk -o /dev/null -w '%{http_code}' "${POST[@]}" "$GW/v0/groups/docs/mcp" \
  -H 'Authorization: Bearer tok-fail' --data "$MCP_INIT")" 500 \
  "「新權杖」tok-fail(YouTrack 斷線)→ 500(mcp-auth 503 經 nginx 轉 500)"
expect_eq "$(curl -sk -o /dev/null -w '%{http_code}' "${POST[@]}" "$GW/v0/groups/docs/mcp" \
  -H 'Authorization: Bearer tok-docs' --data "$MCP_INIT")" 200 \
  "「快取內」tok-docs(TTL 內)→ 200,不重打 YouTrack"

echo
TOTAL_FAIL=$((CHECK_EXIT + PROBE_FAIL))
if [ "$TOTAL_FAIL" -eq 0 ]; then
  echo "local-test: check.sh 全矩陣 + 兩項探測全過"
  exit 0
fi
echo "local-test: 有失敗(check_exit=$CHECK_EXIT probe_fail=$PROBE_FAIL)"
exit 1
