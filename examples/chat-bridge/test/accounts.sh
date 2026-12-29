#!/bin/sh
# Two logins of one site (/app and /u/1/app): a session leaves the one at its limit for the other.
#
#   examples/chat-bridge/test/accounts.sh
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
CDP="${CDP_PORT:-9835}" SITE="${SITE_PORT:-18595}" BRIDGE="${BRIDGE_PORT:-18596}"
W="$(mktemp -d)"
PIDS=
trap 'kill $PIDS 2>/dev/null; wait 2>/dev/null; rm -rf "$W" 2>/dev/null' EXIT
trap 'exit 130' INT TERM

URL="http://127.0.0.4:$SITE"
cat >"$W/sites.json" <<JSON
{ "\$replace": true,
  "fakeacc": { "host": "127.0.0.4:$SITE", "home": "$URL/app", "accounts": true, "limitBox": "#limit", "input": "textarea", "reply": ".reply" } }
JSON
export HOME="$W/home" CHAT_BRIDGE_STATE="$W/state.json" CHAT_BRIDGE_SITES="$W/sites.json"
mkdir -p "$HOME"

wait_url() {
  i=0
  while [ "$i" -lt 100 ]; do
    curl -s -o /dev/null "$1" && return 0
    sleep 0.2
    i=$((i + 1))
  done
  echo "nothing at $1" >&2
  return 1
}

"${CHROME:-google-chrome}" --headless=new --remote-debugging-port="$CDP" --user-data-dir="$W/p" --no-first-run about:blank >"$W/chrome.log" 2>&1 &
PIDS="$PIDS $!"
qjsm "$HERE/fake-chats-server.js" "$SITE" "$HERE" >"$W/site.log" 2>&1 </dev/null &
PIDS="$PIDS $!"
wait_url "http://127.0.0.1:$CDP/json/version" && wait_url "$URL/app" || exit 2
for p in app u/1/app; do curl -s -o /dev/null -X PUT "http://127.0.0.1:$CDP/json/new?$URL/$p"; done
qjsm "$HERE/../chat-bridge.js" --attach --port "$CDP" --listen "$BRIDGE" --idle 1 --timeout 8 serve >"$W/bridge.log" 2>&1 </dev/null &
PIDS="$PIDS $!"
wait_url "http://127.0.0.1:$BRIDGE/v1/models" || { cat "$W/bridge.log"; exit 2; }

rc=0
check() {
  if printf '%s' "$R" | jq -es "$2" >/dev/null 2>&1; then echo "ok   $1"; else echo "FAIL $1: $(printf '%s' "$R" | head -c 600)"; rc=1; fi
}
# ask TEXT STREAM: a request of the session s1
ask() {
  R=$(curl -s -m 60 "http://127.0.0.1:$BRIDGE/v1/chat/completions" -H 'x-session-name: s1' -d "{\"model\":\"fakeacc\",\"stream\":$2,\"messages\":[{\"role\":\"user\",\"content\":\"$1\"}]}")
}
# the account (0, 1) of the tab the session is in
account() { qjsm "$HERE/../chat-bridge.js" --attach --port "$CDP" tabs 2>/dev/null | grep -w s1 | grep -q '/u/1/' && echo 1 || echo 0; }
# full ACCOUNTS: the logins that show their limit banner
full() { qjsm "$HERE/../chat-bridge.js" --attach --port "$CDP" --url "$URL/app" eval "localStorage.setItem('fakefull', '$1'), location.reload()" >/dev/null; sleep 1; }

ask one false
check "a session is served" '.[0].choices[0].message.content == "echo: one"'
first=$(account)
full "$first"
ask two false
check "its login full: served by the other" '.[0].choices[0].message.content == "echo: two"'
second=$(account)
if [ "$second" != "$first" ]; then echo "ok   the session moved to account $second"; else echo "FAIL the session stayed on account $first"; rc=1; fi
ask three true
case $R in *'echo:'*) echo "ok   a streamed one is served" ;; *) echo "FAIL streamed: $R"; rc=1 ;; esac
full 01
ask four false
check "both logins full: refused" '.[0].error.code == "rate_limit_exceeded"'

[ "$rc" = 0 ] || tail -40 "$W/bridge.log"
exit $rc
