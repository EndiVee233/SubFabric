#!/bin/bash
set -e
cd "$(dirname "$0")/editor" || { echo "[SubFabric] 找不到 editor 目录" >&2; exit 1; }
SF_PORT="${PORT:-8321}"
case "$SF_PORT" in
  ''|*[!0-9]*) echo "[SubFabric] 无效端口 PORT=$SF_PORT" >&2; exit 1 ;;
esac
if [ "$SF_PORT" -lt 1 ] || [ "$SF_PORT" -gt 65535 ]; then
  echo "[SubFabric] 无效端口 PORT=$SF_PORT" >&2; exit 1
fi
URL="http://127.0.0.1:${SF_PORT}/"
open_url() {
  (open "$1" 2>/dev/null || xdg-open "$1" 2>/dev/null || true) &
}
# 校验端口身份：已是 SubFabric 实例则直接打开；被未知进程监听则拒绝误杀并退出
if command -v curl >/dev/null 2>&1 && curl -fsS --max-time 1 "${URL}api/version" 2>/dev/null | grep -q '"version"'; then
  open_url "$URL"
  exit 0
fi
if command -v lsof >/dev/null 2>&1 && lsof -nP -iTCP:"$SF_PORT" -sTCP:LISTEN -t >/dev/null 2>&1; then
  echo "[SubFabric] 端口 ${SF_PORT} 已被其他程序占用，未强行结束该进程；请设置 PORT 环境变量后重试。" >&2
  exit 1
fi
# 后台等待 /api/version 就绪后再打开浏览器
(
  i=0
  while [ "$i" -lt 60 ]; do
    sleep 0.25
    if command -v curl >/dev/null 2>&1 && curl -fsS --max-time 1 "${URL}api/version" 2>/dev/null | grep -q '"version"'; then
      open_url "$URL"
      exit 0
    fi
    i=$((i + 1))
  done
) &
exec node server.js
