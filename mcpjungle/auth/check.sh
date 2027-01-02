#!/usr/bin/env bash
# =============================================================================
# check.sh — MCP 閘道「分角色存取」檢查腳本(檢查模式,不改任何東西)。
#
# 對每條受保護路徑,用「無權杖 / 無效權杖 / 對的身分 / 錯的身分」各打一次:
#   無權杖     → 預期 401
#   無效權杖   → 預期 401
#   對的身分   → 預期 2xx(群組入口=該群組成員;管理路徑/claude-tools=管理員)
#   錯的身分   → 預期 403(對照表上「不該進這個入口」的有效身分,見 CHECK_WRONG_PAIRS / NOGROUP_TOKEN)
# 另打一次 /health(不驗權杖,預期 200)。
# 印出每案 PASS/FAIL/SKIP 與統計;exit code:0=沒有 FAIL,1=有 FAIL(SKIP 不影響)。
#
# 用法(閘道網址與權杖一律用參數/環境變數帶入,不寫進指令檔):
#   GATEWAY_URL=https://mcp.example.com \
#   ADMIN_TOKEN=<管理員權杖> DOCS_TOKEN=<docs角色權杖> UI_TOKEN=… DB_TOKEN=… OPS_TOKEN=… \
#   NOGROUP_TOKEN=<不在任何對照群組的有效權杖> \
#   ./check.sh
#   也可以 ./check.sh https://mcp.example.com   (第一個參數=閘道網址)
#
# 環境變數:
#   GATEWAY_URL   閘道網址(或第一個參數)
#   ADMIN_TOKEN   管理員的 YouTrack 權杖(總入口/管理 API/管理頁;claude-tools 也走它)
#   DOCS_TOKEN / UI_TOKEN / DB_TOKEN / OPS_TOKEN   各角色權杖;缺哪個就 SKIP 那些案例
#   NOGROUP_TOKEN 有效、但持有者不在任何對照群組的權杖 → 每個群組入口都要 403
#                 (定案對照表 docs 允許全部 AI-* 成員,「錯的群組」對 docs 只能用這種身分測)
#   CHECK_WRONG_PAIRS  「target:role」配對清單:該角色權杖打 target 入口要 403。
#                 預設 "ui:db ui:ops db:ui db:ops ops:ui ops:db"(定案表下 ui/db/ops 互不重疊;
#                 docs 不設配對,因為所有角色都合法屬 docs)。對照表改了就同步改這裡。
#   CHECK_GROUPS        要測的群組入口,預設 "docs ui db ops claude-tools"
#   CHECK_INSECURE=1   自簽/私有憑證時加 curl --insecure(本地測試用)
#   CHECK_DELAY   每案間隔秒,預設 0.15(避免撞 nginx rate limit 10r/s;可調 0)
# =============================================================================
set -u

GATEWAY_URL="${1:-${GATEWAY_URL:-}}"
CHECK_GROUPS="${CHECK_GROUPS:-docs ui db ops claude-tools}"
CHECK_WRONG_PAIRS="${CHECK_WRONG_PAIRS:-ui:db ui:ops db:ui db:ops ops:ui ops:db}"
NOGROUP_TOKEN="${NOGROUP_TOKEN:-}"
CHECK_DELAY="${CHECK_DELAY:-0.15}"
INVALID_TOKEN="yt-invalid-token-check"
MCP_INIT='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"mcp-auth-check","version":"0.0.0"}}}'

if [ -z "$GATEWAY_URL" ]; then
  echo "錯誤:請提供閘道網址(第一個參數或 GATEWAY_URL)" >&2
  exit 2
fi
GATEWAY_URL="${GATEWAY_URL%/}"

CURL_OPTS=(-sS -o /dev/null -w '%{http_code}' --max-time 20)
[ "${CHECK_INSECURE:-0}" = "1" ] && CURL_OPTS+=(--insecure)

PASS=0; FAIL=0; SKIP=0

group_token() { # docs → DOCS_TOKEN(claude-tools 沒有角色權杖,只有管理員能進)
  local var
  var="$(printf '%s' "$1" | tr '[:lower:]-' '[:upper:]_')_TOKEN"
  printf '%s' "${!var:-}"
}

other_group_token() { # 任一個「不是 $1 群組」的角色權杖;回空=沒得測
  local g t
  for g in $CHECK_GROUPS; do
    [ "$g" = "$1" ] && continue
    [ "$g" = "claude-tools" ] && continue
    t="$(group_token "$g")"
    if [ -n "$t" ]; then printf '%s' "$t"; return; fi
  done
}

record() { # record <PASS|FAIL> <實際> <預期> <案例說明>
  if [ "$1" = PASS ]; then PASS=$((PASS+1)); else FAIL=$((FAIL+1)); fi
  printf '%-4s got=%-3s expected=%-3s  %s\n' "$1" "$2" "$3" "$4"
}

run() { # run <說明> <method> <path> <token(空=不帶)> <預期:401|403|200|2xx>
  local desc="$1" method="$2" path="$3" token="$4" expected="$5" code args
  args=("${CURL_OPTS[@]}" -X "$method" "$GATEWAY_URL$path" -H 'Accept: application/json, text/event-stream')
  if [ "$method" = POST ]; then
    args+=(-H 'Content-Type: application/json' --data "$MCP_INIT")
  fi
  [ -n "$token" ] && args+=(-H "Authorization: Bearer $token")
  code="$(curl "${args[@]}" 2>&1)" || true
  case "$expected" in
    2xx) [ "${code#2}" != "$code" ] && record PASS "$code" "$expected" "$desc" || record FAIL "$code" "$expected" "$desc" ;;
    *)   [ "$code" = "$expected" ] && record PASS "$code" "$expected" "$desc" || record FAIL "$code" "$expected" "$desc" ;;
  esac
  [ "$CHECK_DELAY" != "0" ] && sleep "$CHECK_DELAY"
}

skip() { SKIP=$((SKIP+1)); printf '%-4s %s\n' SKIP "$1"; }

# 受保護路徑清單(管理類 + 各群組入口);供「無權杖/無效權杖」兩輪共用。
protected_paths() {
  printf '%s\n' \
    "POST /mcp" \
    "GET /" \
    "GET /api/v0/servers" \
    "GET /api/v0/tool-groups"
  local g
  for g in $CHECK_GROUPS; do printf 'POST /v0/groups/%s/mcp\n' "$g"; done
}

echo "== 無權杖(全部要 401)=="
while read -r method path; do
  run "無權杖→401  $path" "$method" "$path" "" 401
done < <(protected_paths)

echo "== 無效權杖(全部要 401)=="
while read -r method path; do
  run "無效權杖→401  $path" "$method" "$path" "$INVALID_TOKEN" 401
done < <(protected_paths)

echo "== 對的身分 / 錯的身分 =="
AT="${ADMIN_TOKEN:-}"

# 管理路徑:管理員過(2xx)、一般角色擋(403)
if [ -n "$AT" ]; then
  run "管理員→2xx   /mcp"               POST /mcp "$AT" 2xx
  run "管理員→2xx   /(dashboard)"       GET  /     "$AT" 2xx
  run "管理員→2xx   /api/v0/servers"     GET  /api/v0/servers "$AT" 2xx
  run "管理員→2xx   /api/v0/tool-groups" GET /api/v0/tool-groups "$AT" 2xx
else
  skip "未提供 ADMIN_TOKEN:管理路徑的「對的身分」全部 SKIP"
fi
WG="$(other_group_token none)"
if [ -n "$WG" ]; then
  run "一般角色→403  /mcp"           POST /mcp "$WG" 403
  run "一般角色→403  /(dashboard)"   GET  /     "$WG" 403
  run "一般角色→403  /api/v0/servers" GET /api/v0/servers "$WG" 403
else
  skip "未提供任何角色權杖:管理路徑的「錯的身分」全部 SKIP"
fi

# 群組入口:成員過(2xx);「錯的身分」= CHECK_WRONG_PAIRS 指定的 target:role 配對 + NOGROUP_TOKEN
for g in $CHECK_GROUPS; do
  path="/v0/groups/$g/mcp"
  if [ "$g" = "claude-tools" ]; then
    if [ -n "$AT" ]; then
      run "管理員→2xx   $path" POST "$path" "$AT" 2xx
    else
      skip "未提供 ADMIN_TOKEN:$path 的「對的身分」SKIP"
    fi
  else
    rt="$(group_token "$g")"
    if [ -n "$rt" ]; then
      run "成員→2xx     $path" POST "$path" "$rt" 2xx
    else
      skip "未提供 $(printf '%s' "$g" | tr '[:lower:]-' '[:upper:]_')_TOKEN:$path 的「對的身分」SKIP"
    fi
  fi
  wrong_done=0
  for pair in $CHECK_WRONG_PAIRS; do
    target="${pair%%:*}"; role="${pair##*:}"
    [ "$target" = "$g" ] || continue
    wt="$(group_token "$role")"
    if [ -n "$wt" ]; then
      run "錯的群組($role)→403 $path" POST "$path" "$wt" 403
      wrong_done=1
    else
      skip "未提供 $(printf '%s' "$role" | tr '[:lower:]-' '[:upper:]_')_TOKEN:$path 的「錯的身分」SKIP"
      wrong_done=1
    fi
  done
  if [ -n "$NOGROUP_TOKEN" ]; then
    run "無對照群組→403 $path" POST "$path" "$NOGROUP_TOKEN" 403
    wrong_done=1
  fi
  [ "$wrong_done" = 1 ] || skip "未提供 CHECK_WRONG_PAIRS/NOGROUP_TOKEN 可用案例:$path 的「錯的身分」SKIP"
done

# /health:不驗權杖(監控用,維持既有行為)
run "免權杖→200   /health" GET /health "" 200

echo
echo "passed=$PASS failed=$FAIL skipped=$SKIP"
[ "$FAIL" -eq 0 ] && exit 0 || exit 1
