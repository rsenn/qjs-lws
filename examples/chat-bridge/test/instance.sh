#!/bin/sh
# one running bridge: a second serve, an older one that is restarted, and send/read through the running one, against
# the fake site in a throwaway headless Chrome.
#
#   examples/chat-bridge/test/instance.sh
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

cli() { timeout 60 qjsm "$HERE/../chat-bridge.js" --attach --port "$CDP" --idle 1 --timeout 8 "$@" 2>&1; }
urls() { cli list | awk -F'\t' '$1 == "fake" { print $2 }'; }
rc=0
# is NAME WANT GOT: GOT must contain WANT
is() { case "$3" in *"$2"*) echo "ok   $1" ;; *) echo "FAIL $1: $3"; rc=1 ;; esac; }
bridge() { qjsm "$1/chat-bridge.js" --attach --port "$CDP" --idle 1 --timeout 8 --listen "$2" serve >>"$3" 2>&1 </dev/null & pids_add "$!"; }

bridge "$HERE/.." "$PORT" "$W/new.log"
wait_port "$PORT" || exit 2
is "a second serve does nothing" "already running on port $PORT" "$(cli --listen "$PORT" serve)"

is "send goes to the running bridge" "[echo: first]" "[$(timeout 60 qjsm "$HERE/../chat-bridge.js" --url "$HOMEURL" send first 2>"$W/err")]"
is "nothing typed by the command itself" "[]" "[$(grep 'send typed' "$W/err")]"
ONE=$(urls | head -1)
is "--verbose names the running bridge" "running bridge found on port $PORT" "$(timeout 60 qjsm "$HERE/../chat-bridge.js" --verbose --url "$ONE" read 2>&1 >/dev/null)"
is "--verbose names CDP and why" "drives another browser, using CDP" "$(qjsm "$HERE/../chat-bridge.js" --verbose --attach --port "$CDP" --host localhost --url "$ONE" read 2>&1 >/dev/null)"
is "read goes to it too" "echo: first" "$(timeout 60 qjsm "$HERE/../chat-bridge.js" --url "$ONE" read 2>&1)"
is "its error is printed" "no recorded chat" "$(timeout 60 qjsm "$HERE/../chat-bridge.js" --id nothing read 2>&1)"
is "another browser port stays on CDP" "send typed" "$(qjsm "$HERE/../chat-bridge.js" --attach --port "$CDP" --host localhost --idle 1 --timeout 8 --url "$ONE" send second 2>&1)"
is "a request without the header" "403" "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/v1/command" -d '{"cmd":"eval"}')"
is "a request of a web page" "403" "$(curl -s -o /dev/null -w '%{http_code}' -H 'x-chat-bridge-cli: 1' -H 'Origin: http://example.invalid' "http://127.0.0.1:$PORT/v1/restart" -d '{}')"

# a request naming a chat takes the tab already on it, two at once too
tabs_of() { urls | grep -cxF "$ONE"; }
# the request holds the whole conversation, as a client sends it
said() { printf '{"role":"%s","content":"%s"}' "$1" "$2"; }
HIST="$(said user first),$(said assistant 'echo: first'),$(said user second),$(said assistant 'echo: second')"
ask() { curl -s -m 60 "http://127.0.0.1:$PORT/v1/chat/completions" -H 'content-type: application/json' -H "x-chat-bridge-chat: $ONE" -d "{\"model\":\"fake\",\"messages\":[$HIST,$(said user "$1")]}"; }
BEFORE=$(tabs_of)
is "a request naming a chat" "echo: third" "$(ask third)"
HIST="$HIST,$(said user third),$(said assistant 'echo: third')"
# one of the two comes after the other has grown the chat and may be refused; neither may open a tab
ask fourth >"$W/a" & A=$!
ask fifth >"$W/b" & B=$!
wait "$A" "$B"
is "one of two at once is answered" "echo: f" "$(cat "$W/a" "$W/b")"
is "no further tab is opened" "$BEFORE tabs" "$(tabs_of) tabs"

mkdir -p "$W/t/examples/old"
ln -s "$HERE/../../../lib" "$W/t/lib"
cp "$HERE"/../*.js "$W/t/examples/old/"
touch -d '2020-01-01 00:00' "$W/t/examples/old"/*.js
bridge "$W/t/examples/old" "$OLD" "$W/old.log"
wait_port "$OLD" || exit 2
is "an older one is restarted" "has an older one" "$(cli --listen "$OLD" serve)"
sleep 3
is "it restarts itself" "restarting once" "$(cat "$W/old.log")"
is "and serves again" '"source":"chat-bridge"' "$(curl -s -m 5 "http://127.0.0.1:$OLD/v1/version")"

# a bridge from before /v1/status
MID=$((PORT + 2))
mkdir -p "$W/t/examples/mid"
cp "$HERE"/../*.js "$W/t/examples/mid/"
sed -i "s#path == '/status'#path == '/nostatus'#" "$W/t/examples/mid/chat-bridge.js"
bridge "$W/t/examples/mid" "$MID" "$W/mid.log"
wait_port "$MID" || exit 2
is "status names a bridge with older code" "runs older code without /v1/status" "$(cli --listen "$MID" status)"
is "status with no bridge" "no chat-bridge serves port" "$(cli --listen $((PORT + 3)) status)"
exit "$rc"
