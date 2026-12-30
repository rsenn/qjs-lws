#!/bin/sh
# Runs test-chats.js against the fake site in a throwaway headless Chrome (own profile and port).
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
CDP="${CDP_PORT:-9334}" SITE="${SITE_PORT:-18090}"
W="$(mktemp -d)"
PIDS=""
NL='
'

pids_add() {
  PIDS="${PIDS}${PIDS:+$NL}$1"
}

cleanup() {
  old_ifs=$IFS
  IFS=$NL
  for p in $PIDS; do
    [ -n "$p" ] && kill "$p" 2>/dev/null
  done
  IFS=$old_ifs
  wait 2>/dev/null
  rm -rf "$W"
}
trap cleanup EXIT

wait_port() {
  i=0
  while [ "$i" -lt 100 ]; do
    if command -v nc >/dev/null 2>&1 && nc -z 127.0.0.1 "$1" >/dev/null 2>&1; then
      return 0
    fi
    # without nc: curl exits 7 only when nothing listens
    if curl -s -o /dev/null -m 2 "http://127.0.0.1:$1/" || [ $? != 7 ]; then
      return 0
    fi
    sleep 0.2
    i=$((i + 1))
  done
  return 1
}

"${CHROME:-google-chrome}" --headless=new --remote-debugging-port="$CDP" --user-data-dir="$W/p" --no-first-run about:blank >/dev/null 2>&1 &
pids_add "$!"
qjsm "$HERE/fake-chats-server.js" "$SITE" "$HERE" >/dev/null 2>&1 </dev/null &
pids_add "$!"
wait_port "$CDP" && wait_port "$SITE" || { echo "no chrome or site" >&2; exit 2; }
qjsm "$HERE/test-chats.js" "$CDP" "$SITE"
