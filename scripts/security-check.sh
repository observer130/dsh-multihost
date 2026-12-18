#!/usr/bin/env bash
# dsh-multihost 安全验收
#
# 只做负向断言，不写任何数据。用法：
#   scripts/security-check.sh                        # 自动找本机端口（仅匿名断言）
#   scripts/security-check.sh http://127.0.0.1:43619 # 目标地址
#   scripts/security-check.sh 'http://127.0.0.1:43619/?token=<启动 token>'  # 从访问 URL 取 token
#   scripts/security-check.sh http://127.0.0.1:43619 <token>               # 显式传 token
#   DSH_MULTIHOST_TOKEN=<token> scripts/security-check.sh
#
# engines.dsh 限定 0.3.0+，宿主 `webServer.register` 默认 auth:'required'，同源裸 curl
# 会先拿到 401/503 而不是插件的 403。带 token 时脚本先 `GET /?token=` 换浏览器 cookie，
# 再用该 cookie 跑完整用例；没有 token 时只跑匿名负向断言（health/未认证拒绝/
# 跨源拒绝），认证用例标 SKIP。
#
# 退出码：0 全过；1 有失败项。

set -u

BASE="${1:-}"
TOKEN="${2:-${DSH_MULTIHOST_TOKEN:-}}"

# BASE 里带 ?token=… 时拆出来（桌面版日志里的访问 URL 直接可用）
case "$BASE" in
  *token=*)
    TOKEN="${BASE#*token=}"
    TOKEN="${TOKEN%%&*}"
    BASE="${BASE%%\?*}"
    ;;
esac

fail=0
pass=0

say() { printf '%s\n' "$*"; }
ok() { pass=$((pass + 1)); say "PASS  $*"; }
bad() { fail=$((fail + 1)); say "FAIL  $*"; }

JAR="$(mktemp "${TMPDIR:-/tmp}/multihost-security.XXXXXX" 2>/dev/null || true)"
cleanup() { [ -n "$JAR" ] && rm -f "$JAR"; }
trap cleanup EXIT

if [ -z "$BASE" ]; then
  for port in $(ss -ltn 2>/dev/null | awk '/127\.0\.0\.1:/{split($4,a,":"); print a[2]}' | sort -un); do
    code=$(curl -s -m 1 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/dsh-multihost/api/health" 2>/dev/null || true)
    if [ "$code" = "200" ]; then
      # 多个实例时取 host 数最多的那个不现实，这里取最后一个命中的并在输出里标明
      BASE="http://127.0.0.1:$port"
    fi
  done
  BASE="${BASE%/}"
fi

if [ -z "$BASE" ]; then
  say "找不到运行中的 dsh-multihost（先启动 DSH Desktop，或显式传 base URL）"
  exit 1
fi

# 统一成不带尾斜杠的 origin（带 `/?token=…` 传进来也能用）
BASE="${BASE%/}"

say "目标：$BASE"

health=$(curl -s -m 5 "$BASE/dsh-multihost/api/health" || true)
case "$health" in
  *'"product":"dsh-multihost"'*) ok "health 返回 product（anonymous 路由）" ;;
  *) bad "health 异常：${health:0:120}" ;;
esac

# 判定宿主的认证面：0.3.0+ 默认 required 会先回 401/503；OPEN 分支仅保留作开发诊断
# （若宿主或反向代理放行匿名 state 时仍能跑完整用例），不是受支持版本的常态。
OPEN=0
AUTHED=0
state_code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$BASE/dsh-multihost/api/state" || true)
if [ "$state_code" = "200" ]; then
  OPEN=1
  say "认证：宿主未启用鉴权（或已放行匿名），跑完整用例"
elif [ -n "$TOKEN" ] && [ -n "$JAR" ]; then
  code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' -c "$JAR" "$BASE/?token=$TOKEN" || true)
  if { [ "$code" = "303" ] || [ "$code" = "302" ] || [ "$code" = "200" ]; } && grep -q 'dsh' "$JAR" 2>/dev/null; then
    AUTHED=1
    say "认证：已用启动 token 换取浏览器 cookie"
  else
    say "认证：token 交换失败（HTTP $code），只跑匿名断言"
  fi
else
  say "认证：宿主要求登录（0.3.0+ 默认 required），未提供 token → 只跑匿名断言"
fi

say ''

AC=()
if [ "$AUTHED" = "1" ]; then AC=(-b "$JAR"); fi

# 需要认证才可判定的用例；未认证/无 token 时 SKIP。
need_auth() {
  if [ "$OPEN" = "1" ] || [ "$AUTHED" = "1" ]; then return 0; fi
  say "SKIP  $1（需要启动 token：scripts/security-check.sh <base> <token> 或 DSH_MULTIHOST_TOKEN）"
  return 1
}

state=''
if [ "$OPEN" = "1" ] || [ "$AUTHED" = "1" ]; then
  state=$(curl -s -m 10 "${AC[@]}" "$BASE/dsh-multihost/api/state" || true)
  case "$state" in
    *'"ok":true'*) ok "state 可读" ;;
    *) bad "state 异常：${state:0:120}" ;;
  esac

  leak=0
  case "$state" in *dsh-auth-*) leak=1 ;; esac
  case "$state" in *'"token"'*) leak=1 ;; esac
  case "$state" in *'"cookie"'*) leak=1 ;; esac
  if [ "$leak" = "0" ]; then
    ok "state 不含 token / cookie / dsh-auth-"
  else
    bad "state 里出现了凭据字段"
  fi
else
  case "$state_code" in
    401|503) ok "未认证访问 state 被宿主拒绝（$state_code）" ;;
    403) ok "未认证访问 state 被插件 guard 拒绝（403）" ;;
    *) bad "未认证访问 state 期望 401/403/503，实际 $state_code" ;;
  esac
fi

# 跨源/伪造来源请求：无论是否登录都必须被拒（登录态下用 cookie 跑更有说服力）。
expect_rejected() {
  local label="$1"
  local code="$2"
  case "$code" in
    403) ok "$label → 403" ;;
    401|503) ok "$label → $code（宿主认证先拒）" ;;
    *) bad "$label → $code（期望 403；宿主认证先拒时接受 401/503）" ;;
  esac
}

code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "${AC[@]}" \
  -X POST -H 'Origin: http://evil' -H 'content-type: application/json' \
  -H 'x-dsh-multihost-action: 1' -d '{}' "$BASE/dsh-multihost/api/hosts" || true)
expect_rejected "跨源 Origin POST" "$code"

code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "${AC[@]}" \
  -X POST -H 'sec-fetch-site: cross-site' -H 'content-type: application/json' \
  -H 'x-dsh-multihost-action: 1' -d '{}' "$BASE/dsh-multihost/api/hosts" || true)
expect_rejected "sec-fetch-site: cross-site" "$code"

code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "${AC[@]}" \
  -H 'Host: evil.test' "$BASE/dsh-multihost/api/state" || true)
expect_rejected "伪造 Host 头" "$code"

if need_auth "缺自定义头 → 403"; then
  code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "${AC[@]}" \
    -X POST -H 'content-type: application/json' -d '{}' "$BASE/dsh-multihost/api/hosts" || true)
  [ "$code" = "403" ] && ok "缺自定义头 → 403" || bad "缺自定义头 → $code（期望 403）"
fi

if need_auth "非 JSON 变更请求 → 415"; then
  code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "${AC[@]}" \
    -X POST -H 'content-type: text/plain' -H 'x-dsh-multihost-action: 1' -d '{}' "$BASE/dsh-multihost/api/hosts" || true)
  [ "$code" = "415" ] && ok "非 JSON 变更请求 → 415" || bad "非 JSON 变更请求 → $code（期望 415）"
fi

# 远端工作区「在 VS Code 中打开」：只接受本机同源 + action 头 + 已知 Host 的
# 工作区路径；失败路径绝不能落到 xdg-open。
if need_auth "open-vscode 缺自定义头 → 403"; then
  code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "${AC[@]}" \
    -X POST -H 'content-type: application/json' -d '{}' \
    "$BASE/dsh-multihost/api/open-vscode" || true)
  [ "$code" = "403" ] && ok "open-vscode 缺自定义头 → 403" || bad "open-vscode 缺自定义头 → $code（期望 403）"
fi

code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "${AC[@]}" \
  -X POST -H 'Origin: http://evil' -H 'content-type: application/json' \
  -H 'x-dsh-multihost-action: 1' -d '{}' "$BASE/dsh-multihost/api/open-vscode" || true)
expect_rejected "open-vscode 跨源 Origin" "$code"

if need_auth "open-vscode 非 JSON → 415"; then
  code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "${AC[@]}" \
    -X POST -H 'content-type: text/plain' -H 'x-dsh-multihost-action: 1' \
    -d '{}' "$BASE/dsh-multihost/api/open-vscode" || true)
  [ "$code" = "415" ] && ok "open-vscode 非 JSON → 415" || bad "open-vscode 非 JSON → $code（期望 415）"
fi

if need_auth "open-vscode GET → 405"; then
  code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "${AC[@]}" \
    "$BASE/dsh-multihost/api/open-vscode" || true)
  [ "$code" = "405" ] && ok "open-vscode GET → 405" || bad "open-vscode GET → $code（期望 405）"
fi

if need_auth "open-vscode 未知 Host → 404"; then
  code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "${AC[@]}" \
    -X POST -H 'content-type: application/json' -H 'x-dsh-multihost-action: 1' \
    -d '{"hostId":"h_00000000","path":"/tmp"}' "$BASE/dsh-multihost/api/open-vscode" || true)
  [ "$code" = "404" ] && ok "open-vscode 未知 Host → 404" || bad "open-vscode 未知 Host → $code（期望 404）"
fi

# 设置页「远程主机」在浏览器打开：路由只接收 hostId；安全用例都不应触达浏览器。
if need_auth "open-web 缺自定义头 → 403"; then
  code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "${AC[@]}" \
    -X POST -H 'content-type: application/json' -d '{}' \
    "$BASE/dsh-multihost/api/open-web" || true)
  [ "$code" = "403" ] && ok "open-web 缺自定义头 → 403" || bad "open-web 缺自定义头 → $code（期望 403）"
fi

code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "${AC[@]}" \
  -X POST -H 'Origin: http://evil' -H 'content-type: application/json' \
  -H 'x-dsh-multihost-action: 1' -d '{}' "$BASE/dsh-multihost/api/open-web" || true)
expect_rejected "open-web 跨源 Origin" "$code"

if need_auth "open-web 非 JSON → 415"; then
  code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "${AC[@]}" \
    -X POST -H 'content-type: text/plain' -H 'x-dsh-multihost-action: 1' \
    -d '{}' "$BASE/dsh-multihost/api/open-web" || true)
  [ "$code" = "415" ] && ok "open-web 非 JSON → 415" || bad "open-web 非 JSON → $code（期望 415）"
fi

if need_auth "open-web GET → 405"; then
  code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "${AC[@]}" \
    "$BASE/dsh-multihost/api/open-web" || true)
  [ "$code" = "405" ] && ok "open-web GET → 405" || bad "open-web GET → $code（期望 405）"
fi

if need_auth "open-web 未知 Host → 404"; then
  code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "${AC[@]}" \
    -X POST -H 'content-type: application/json' -H 'x-dsh-multihost-action: 1' \
    -d '{"hostId":"h_00000000"}' "$BASE/dsh-multihost/api/open-web" || true)
  [ "$code" = "404" ] && ok "open-web 未知 Host → 404" || bad "open-web 未知 Host → $code（期望 404）"
fi

host_id=$(printf '%s' "$state" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const j=JSON.parse(s);process.stdout.write(j.hosts?.[0]?.hostId??'')}catch{}})" 2>/dev/null || true)
if need_auth "open-vscode 路径用例"; then
  if [ -n "$host_id" ]; then
    code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "${AC[@]}" \
      -X POST -H 'content-type: application/json' -H 'x-dsh-multihost-action: 1' \
      -d "{\"hostId\":\"$host_id\",\"path\":\"relative/path\"}" "$BASE/dsh-multihost/api/open-vscode" || true)
    [ "$code" = "400" ] && ok "open-vscode 非绝对路径 → 400" || bad "open-vscode 非绝对路径 → $code（期望 400）"

    code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "${AC[@]}" \
      -X POST -H 'content-type: application/json' -H 'x-dsh-multihost-action: 1' \
      -d "{\"hostId\":\"$host_id\",\"path\":\"/multihost-security-check-outside\"}" \
      "$BASE/dsh-multihost/api/open-vscode" || true)
    [ "$code" = "400" ] && ok "open-vscode 越界路径 → 400" || bad "open-vscode 越界路径 → $code（期望 400）"
  else
    say "SKIP  open-vscode 路径用例（还没有 Host）"
  fi
fi

DSH_ROOT="${DSH_HOME:-$HOME/.dsh}"
REG="$DSH_ROOT/dsh-multihost.json"
if [ -f "$REG" ]; then
  mode=$(stat -c '%a' "$REG" 2>/dev/null || echo '?')
  [ "$mode" = "600" ] && ok "注册表权限 600" || bad "注册表权限 $mode（期望 600）"
else
  say "SKIP  注册表尚未创建（还没添加 Host）"
fi

CACHE="$DSH_ROOT/dsh-multihost-cache.json"
if [ -f "$CACHE" ]; then
  mode=$(stat -c '%a' "$CACHE" 2>/dev/null || echo '?')
  [ "$mode" = "600" ] && ok "缓存权限 600" || bad "缓存权限 $mode（期望 600）"
fi

say ''
say "结果：$pass 通过，$fail 失败"
[ "$fail" -eq 0 ]
