#!/usr/bin/env bash
# 起一个隔离 profile 的 dsh web 实例，专供 scripts/ui-check.mjs 自检。
#
#   DSH_APP=/path/to/resources/app DSH_HOME="$PWD/.tmp/dsh-home" DSH_TEST_PORT=3103 \
#     scripts/dev-server.sh
#
# 用受控后台 job 运行，不要用 shell 的 `&`。
# 首次会从 $DSH_HOME/profiles/desktop 复制出 $DSH_HOME/profiles/pb-test
# （$DSH_HOME 默认 ~/.dsh，DSH_TEST_PROFILE 可改 profile 名）。
# 端口默认 3100，可用 DSH_TEST_PORT 覆盖。
# DSH_APP 指向桌面版 resources/app 时自动推导 node 与 dsh CLI；
# 也可用 DSH_TEST_NODE / DSH_TEST_DSH_BIN 显式覆盖。

set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="${DSH_TEST_OUT:-$ROOT/.tmp}"
APP="${DSH_APP:-}"
NODE="${DSH_TEST_NODE:-}"
DSH_BIN="${DSH_TEST_DSH_BIN:-}"
PROFILE="${DSH_TEST_PROFILE:-pb-test}"
PORT="${DSH_TEST_PORT:-3100}"
HOME_DIR="${DSH_HOME:-$HOME/.dsh}"

if [ -n "$APP" ]; then
  APP="$(cd "$APP" && pwd)"
  [ -z "$NODE" ] && NODE="$APP/../runtime/bin/node"
  [ -z "$DSH_BIN" ] && DSH_BIN="$APP/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js"
  # runtime/bin/node 是 Electron 的 launcher 包装，需要它指向真正的 desktop 二进制。
  if [ -z "${DSH_DESKTOP_NODE_EXECUTABLE:-}" ] && [ -x "$APP/../../deepseek-harness" ]; then
    export DSH_DESKTOP_NODE_EXECUTABLE="$APP/../../deepseek-harness"
  fi
else
  [ -z "$NODE" ] && NODE="$(command -v node || true)"
fi

if [ -z "$NODE" ]; then
  echo "找不到 node：用 DSH_TEST_NODE 指定，或 DSH_APP 指向桌面版 resources/app" >&2
  exit 1
fi
if [ -z "$DSH_BIN" ]; then
  echo "找不到 dsh CLI：用 DSH_TEST_DSH_BIN 指定，或 DSH_APP 指向桌面版 resources/app" >&2
  exit 1
fi
if [ ! -x "$NODE" ]; then
  echo "node 不存在：$NODE（用 DSH_TEST_NODE 指定）" >&2
  exit 1
fi
if [ ! -f "$DSH_BIN" ]; then
  echo "dsh CLI 不存在：$DSH_BIN" >&2
  exit 1
fi

if [ ! -d "$HOME_DIR/profiles/$PROFILE" ]; then
  echo "初始化测试 profile：$HOME_DIR/profiles/$PROFILE" >&2
  cp -r "$HOME_DIR/profiles/desktop" "$HOME_DIR/profiles/$PROFILE"
fi

# profile 按包名索引插件：旧包名 dsh-peerbar 要迁到 dsh-multihost，依赖里的 link:
# 也要指向当前检出目录，否则新包名的插件不会被加载，自检实际验证的是空壳。
PROFILE_PKG="$HOME_DIR/profiles/$PROFILE/package.json"
if [ -f "$PROFILE_PKG" ] && ! grep -qF "\"dsh-multihost\": \"link:$ROOT\"" "$PROFILE_PKG"; then
  echo "把测试 profile 的插件依赖重指到 $ROOT" >&2
  "$NODE" -e '
    const fs = require("node:fs")
    const [file, target] = process.argv.slice(1)
    const pkg = JSON.parse(fs.readFileSync(file, "utf8"))
    const deps = pkg.dependencies ?? {}
    delete deps["dsh-peerbar"]
    deps["dsh-multihost"] = target
    pkg.dependencies = deps
    const bundles = pkg.dsh?.profile?.bundles
    if (Array.isArray(bundles)) {
      const mapped = bundles.map((name) => (name === "dsh-peerbar" ? "dsh-multihost" : name))
      if (!mapped.includes("dsh-multihost")) mapped.push("dsh-multihost")
      pkg.dsh.profile.bundles = mapped
    }
    fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`)
  ' "$PROFILE_PKG" "link:$ROOT"
fi

# 复制过来的 profile 里，dsh-multihost 可能仍指向别处的检出目录。
# 不重指的话，即使自检通过，验证的也不是本次改动，所以每次启动都钉到当前工作树。
LINK="$HOME_DIR/profiles/$PROFILE/node_modules/dsh-multihost"
OLD_LINK="$HOME_DIR/profiles/$PROFILE/node_modules/dsh-peerbar"
[ -L "$OLD_LINK" ] && rm -f "$OLD_LINK"
if [ -L "$LINK" ] || [ -e "$LINK" ]; then
  # 用原始链接值比较：旧链接可能经过兼容软链仍解析到同一目录，但它指的不是新路径。
  CURRENT="$(readlink "$LINK" 2>/dev/null || true)"
  if [ "$CURRENT" != "$ROOT" ]; then
    echo "把测试 profile 的 dsh-multihost 重指到当前工作树：$ROOT" >&2
    ln -sfn "$ROOT" "$LINK"
  fi
else
  ln -sfn "$ROOT" "$LINK"
fi

cd "$ROOT"
# 自检用 shim（假 code / xdg-open）：只在显式开启时进 PATH，避免影响日常开发。
# ui-check 用它验证宿主半是否把 vscode:// 交给 OS，同时不真的弹 VS Code 窗口。
if [ "${DSH_TEST_SHIMS:-}" = "1" ]; then
  SHIM_DIR="$OUT_DIR/shims"
  mkdir -p "$SHIM_DIR"
  printf '#!/bin/sh\nexit 0\n' > "$SHIM_DIR/code"
  cat > "$SHIM_DIR/xdg-open" <<'SH'
#!/bin/sh
printf '%s\n' "$1" >> "$(dirname "$0")/../open-vscode-uri.txt"
exit 0
SH
  chmod +x "$SHIM_DIR/code" "$SHIM_DIR/xdg-open"
  export PATH="$SHIM_DIR:$PATH"
fi
exec "$NODE" "$DSH_BIN" --profile "$PROFILE" --host 127.0.0.1 --port "$PORT" --no-open
