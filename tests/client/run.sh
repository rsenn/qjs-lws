#!/bin/sh
# run.sh [FILE.mjs] [FILTER]: start the mock server, run FILE on each of $RUNTIMES
# QJSLWS_BUILD: build directory with lws.so (default build/x86_64-linux-gnu)
dir=$(cd "$(dirname "$0")" && pwd)
root=${dir%/tests/client}
file=${1:-scenarios.mjs}
export QUICKJS_MODULE_PATH="${QJSLWS_BUILD:-$root/build/x86_64-linux-gnu};$root/lib"
out=$(mktemp)
node "$dir/mock-server.mjs" >"$out" &
server=$!
trap 'kill $server 2>/dev/null; rm -f "$out"' EXIT INT TERM
i=0
while [ ! -s "$out" ]; do
  i=$((i + 1))
  [ $i -gt 100 ] && echo 'mock server did not start' >&2 && exit 1
  sleep 0.05
done
url=$(sed 's/.*"url":"\([^"]*\)".*/\1/' "$out")
control=$(sed 's/.*"control":"\([^"]*\)".*/\1/' "$out")
status=0
for rt in ${RUNTIMES:-qjsm bun node}; do
  command -v "$rt" >/dev/null || continue
  case $file in /*) path=$file ;; *) path=$dir/$file ;; esac
  timeout 600 "$rt" "$path" "$url" "$control" "${2:-}" || status=1
done
exit $status
