#!/bin/bash
# Runs test-chats.js against the fake site in a throwaway headless Chrome (own profile and port).
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
CDP="${CDP_PORT:-9334}" SITE="${SITE_PORT:-18090}"
W="$(mktemp -d)"
PIDS=()
trap 'for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null; done; wait 2>/dev/null; rm -rf "$W"' EXIT
wait_port() { for _ in $(seq 100); do (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null && return 0; sleep 0.2; done; return 1; }
"${CHROME:-google-chrome}" --headless=new --remote-debugging-port="$CDP" --user-data-dir="$W/p" --no-first-run about:blank >/dev/null 2>&1 &
PIDS+=($!)
qjsm "$HERE/fake-chats-server.js" "$SITE" "$HERE" >/dev/null 2>&1 </dev/null &
PIDS+=($!)
wait_port "$CDP" && wait_port "$SITE" || { echo "no chrome or site" >&2; exit 2; }
qjsm "$HERE/test-chats.js" "$CDP" "$SITE"
