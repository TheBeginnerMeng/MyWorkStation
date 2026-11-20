#!/bin/bash
# ============================================================
#  OpsDesk 跨平台启动器（公共逻辑，请勿直接执行本文件）
#
#  由两个入口脚本共同调用：
#    启动.sh       —— Linux / 麒麟 / UOS / openEuler（图形界面可双击）
#    启动.command  —— macOS（Finder 双击运行）
#
#  本文件只负责「起服务 + 打开浏览器」这一件事，
#  具体的入口差异放在各自的壳里，避免两份逻辑各改各的。
# ============================================================

# 被 source 时 BASH_SOURCE[0] 指向本文件自身；直接执行时指向 $0
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$APP_DIR" || exit 1

# 精简系统未设 locale 时，Python 输出中文会因编码退化成 ASCII 而崩。
# 这里兜一个 UTF-8 locale（麒麟一般已有 zh_CN.UTF-8，不影响）。
if ! printf '%s' "${LC_ALL:-${LANG:-}}" | grep -qi 'utf-\?8'; then
  export LC_ALL=C.UTF-8 LANG=C.UTF-8 2>/dev/null || true
fi

PORT="${OPSDESK_PORT:-5173}"
URL="http://localhost:${PORT}/index.html"

# ---- 跨平台打开浏览器 ----
# 注意：不能只看 `command -v open`，Linux 上可能存在同名但语义不同的
# /usr/bin/open（xdg-utils 的替代品，参数不兼容）。因此按优先级依次
# 尝试，且只接受 macOS 特有的 /usr/bin/open。
open_browser() {
  local target="$1"
  if command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$target" >/dev/null 2>&1 &
  elif command -v sensible-browser >/dev/null 2>&1; then
    sensible-browser "$target" >/dev/null 2>&1 &
  elif [ -x /usr/bin/open ] && [ "$(uname -s)" = "Darwin" ]; then
    /usr/bin/open "$target" >/dev/null 2>&1 &
  elif command -v firefox >/dev/null 2>&1; then
    firefox "$target" >/dev/null 2>&1 &
  elif command -v chromium >/dev/null 2>&1; then
    chromium "$target" >/dev/null 2>&1 &
  elif command -v chromium-browser >/dev/null 2>&1; then
    chromium-browser "$target" >/dev/null 2>&1 &
  elif command -v google-chrome >/dev/null 2>&1; then
    google-chrome "$target" >/dev/null 2>&1 &
  else
    return 1
  fi
  return 0
}

echo ""
echo "  ╭──────────────────────────────────────╮"
echo "  │            OpsDesk 启动器             │"
echo "  ╰──────────────────────────────────────╯"
echo ""

# ---- 端口探测：ss / netstat / lsof 三种都试，兼容精简版麒麟系统 ----
port_in_use() {
  # 精确判断端口是否被监听，不去 grep 文本输出（各系统 netstat 的
  # 选项支持差异太大：macOS 的 netstat 不支持 -l，输出格式也各不相同）
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1
    return $?
  fi
  if command -v ss >/dev/null 2>&1; then
    ss -ltn 2>/dev/null | grep -qE "(^|[^0-9])${PORT}[[:space:]]"
    return $?
  fi
  if command -v netstat >/dev/null 2>&1; then
    # -a 覆盖全部连接状态，-n 关闭名字解析（Linux/macOS 都支持）
    netstat -an 2>/dev/null | grep -qE "(^|[^0-9])${PORT}[[:space:]]"
    return $?
  fi
  return 1
}

# 端口已被占用：多半是服务已经在跑，直接打开即可
if port_in_use; then
  echo "  ✓ 检测到 ${PORT} 端口已有服务，直接打开浏览器"
  open_browser "$URL"
  echo "  → ${URL}"
  echo ""
  exit 0
fi

# ---- 找一个可用的 Python ----
PY=""
if command -v python3 >/dev/null 2>&1; then
  PY=python3
elif command -v python >/dev/null 2>&1; then
  PY=python
fi

# ---- Python 版本兜底：麒麟 V10 的 python3 一般 >= 3.7，
#      但万一装的是 Python 2，下面的 f-string 会直接语法报错。 ----
if [ -n "$PY" ]; then
  if ! "$PY" -c 'import sys; sys.exit(0 if sys.version_info[0] == 3 else 1)' >/dev/null 2>&1; then
    echo "  ! 检测到 $PY 不是 Python 3，尝试其它解释器…"
    PY=""
    for cand in python3.11 python3.10 python3.9 python3.8 python3.7 python3.6; do
      if command -v "$cand" >/dev/null 2>&1; then PY="$cand"; break; fi
    done
  fi
fi

if [ -z "$PY" ]; then
  echo "  ! 未检测到 Python 3，退回「直接打开文件」模式"
  echo "    （功能完全可用，数据同样保存在本机浏览器）"
  echo ""
  open_browser "index.html"
  echo "  ! 未找到可用的浏览器命令，请手动在浏览器地址栏打开 index.html"
  echo ""
  exit 0
fi

echo "  · 正在启动本地服务（$PY serve.py $PORT）..."
"$PY" serve.py "$PORT" >/dev/null 2>&1 &
SRV_PID=$!
trap 'kill $SRV_PID 2>/dev/null' EXIT INT TERM
sleep 1

if ! kill -0 $SRV_PID 2>/dev/null; then
  echo "  ✗ 服务启动失败，请检查 ${PORT} 端口是否被占用"
  echo "    可换端口启动：OPSDESK_PORT=5174 ./启动.sh"
  read -r -p "  按回车键退出…"
  exit 1
fi

if open_browser "$URL"; then
  echo "  ✓ 已启动并打开浏览器 → $URL"
else
  echo "  ✓ 已启动 → $URL"
  echo "  ! 未找到可用的浏览器命令，请手动在浏览器地址栏打开上面的地址"
fi
echo ""
echo "  · 数据保存在本机浏览器（localStorage + IndexedDB 双写）"
echo "  · 并自动备份到同目录 opsdesk-data.json（换电脑连同文件夹一起拷即可）"
echo "  · 按 Control + C 结束服务"
echo ""

wait $SRV_PID
