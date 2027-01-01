#!/bin/sh
# the web inspector (doc/INSPECT.md) on a running bridge, against the fake site in a throwaway headless Chrome.
#
#   examples/chat-bridge/test/inspect.sh
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
CDP="${CDP_PORT:-9337}" SITE="${SITE_PORT:-18099}" PORT="${BRIDGE_PORT:-18100}"
OLD=$((PORT + 1))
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
  for _ in 1 2 3 4 5; do rm -rf "$W" 2>/dev/null && break; sleep 1; done
}
trap cleanup EXIT

HOMEURL="http://127.0.0.4:$SITE/?names=1"
cat > "$W/sites.json" <<JSON
{ "\$replace": true,
  "fake": { "host": "127.0.0.4:$SITE", "home": "$HOMEURL", "input": "textarea", "reply": ".reply, .answer", "user": ".user", "chat": "http://127.0.0.4:$SITE/c/{id}" } }
JSON
export HOME="$W/home" CHAT_BRIDGE_STATE="$W/state.json" CHAT_BRIDGE_SITES="$W/sites.json"
mkdir -p "$HOME/.cache/chat-bridge"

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
  echo "nothing on port $1" >&2
  return 1
}

"${CHROME:-google-chrome}" --headless=new --remote-debugging-port="$CDP" --user-data-dir="$W/p" --no-first-run about:blank >"$W/chrome.log" 2>&1 &
pids_add "$!"
qjsm "$HERE/fake-chats-server.js" "$SITE" "$HERE" "$W/clock" >"$W/site.log" 2>&1 </dev/null &
pids_add "$!"
wait_port "$CDP" && wait_port "$SITE" || exit 2

rc=0
# is NAME WANT GOT: GOT must contain WANT
is() { case "$3" in *"$2"*) echo "ok   $1" ;; *) echo "FAIL $1: $3"; rc=1 ;; esac; }
qjsm "$HERE/../chat-bridge.js" --attach --port "$CDP" --idle 1 --timeout 8 --listen "$PORT" serve >"$W/bridge.log" 2>&1 </dev/null &
pids_add "$!"
wait_port "$PORT" || exit 2
U="http://127.0.0.1:$PORT"

is "the page" "chat-bridge inspector" "$(curl -s -m 5 "$U/ui")"
is "a foreign host is refused" "403" "$(curl -s -m 5 -o /dev/null -w '%{http_code}' -H 'Host: evil.example' "$U/inspect")"
is "a reply" "echo: hello" "$(curl -s -m 60 "$U/v1/chat/completions" -d '{"model":"fake","messages":[{"role":"user","content":"hello"}]}')"
is "a streamed reply" "[DONE]" "$(curl -s -m 60 "$U/v1/chat/completions" -d '{"model":"fake","stream":true,"messages":[{"role":"user","content":"again"}]}')"
S=$(curl -s -m 10 "$U/inspect")
is "finished requests with their peer" '"path":"/v1/chat/completions","peer":"127.0.0.1:' "$S"
is "nothing in flight" '"active":[]' "$S"
is "the tab of the bridge" '"bridge":{"site":"fake"' "$S"
is "the open connection" '"sent":' "$S"
is "no message text" '0' "$(printf '%s' "$S" | grep -c 'echo: hello')"
is "the history expands" 'echo: hello' "$(qjsm "$HERE/inspect-expand.js" "$CDP" "$U/ui")"
is "the tree of tabs and chats" 'New chat | New chat' "$(qjsm "$HERE/inspect-expand.js" "$CDP" "$U/ui" tree)"
curl -s -m 5 "$U/inspect/log" >/dev/null
is "another reply" "echo: panes" "$(curl -s -m 60 "$U/v1/chat/completions" -d '{"model":"fake","messages":[{"role":"user","content":"panes"}]}')"
L=$(curl -s -m 10 "$U/inspect/log")
is "CDP traffic without --verbose" 'Runtime.evaluate' "$L"
is "the traffic with the client" 'POST /v1/chat/completions' "$L"
is "the inspector is not logged" '0' "$(grep -c 'GET /inspect' "$HOME/.cache/chat-bridge/bridge.log")"
is "no CDP traffic in the log file" '0' "$(grep -c ' cdp ' "$HOME/.cache/chat-bridge/bridge.log")"
is "the panes on the page" 'Runtime' "$(qjsm "$HERE/inspect-expand.js" "$CDP" "$U/ui" log)"
exit $rc
