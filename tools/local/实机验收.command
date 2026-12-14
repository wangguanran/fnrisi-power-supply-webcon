#!/bin/zsh -l
set -eu
cd "${0:A:h}/../.."
if ! command -v node >/dev/null && [[ -x "$HOME/.hermes/node/bin/node" ]]; then
  export PATH="$HOME/.hermes/node/bin:$PATH"
fi
if [[ ! -x node_modules/.bin/tsx ]]; then
  echo '请先在仓库根目录运行 npm ci 和 npm run build。'
  exit 1
fi
server_pid=''
function stop_verification_server() {
  if [[ -n "$server_pid" ]]; then
    kill -TERM "$server_pid" 2>/dev/null || true
    wait "$server_pid" || true
  fi
}
trap stop_verification_server EXIT
function dps_monitor_ready() {
  curl -fsS --max-time 2 http://127.0.0.1:4188/api/status 2>/dev/null | grep -q '"opening":'
}
if ! dps_monitor_ready; then
  node --import tsx tools/local/server.ts &
  server_pid=$!
  for attempt in {1..20}; do
    if dps_monitor_ready; then break; fi
    sleep 0.25
  done
  if ! dps_monitor_ready; then
    echo '本机服务启动失败，请检查 4188 端口。'
    exit 1
  fi
fi
echo '只读验收将临时锁定面板，不修改输出或设定。请保留 USB 连接。'
node --import tsx tools/local/verify.ts --hardware
echo "验证通过。测量结果位于 $PWD/.run/"
