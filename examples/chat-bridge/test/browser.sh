#!/bin/bash
# The bridge's own browser: started next to a browser of another profile, reused, started again, never the other one.
# Needs google-chrome (or $CHROME), qjsm, curl, jq; headless, no logins touched.
HERE=$(cd "$(dirname "$0")" && pwd)
W=$(mktemp -d)
CDP=${CDP:-9345} SITE=${SITE:-18105} BRIDGE=${BRIDGE:-18106}
export HOME="$W/home" CHAT_BRIDGE_STATE="$W/state.json" CHAT_BRIDGE_SITES="$W/sites.json" CHAT_BRIDGE_BROWSER_ARGS=--headless=new
export CHAT_BRIDGE_BROWSER="${CHROME:-$(command -v google-chrome)}"
mkdir -p "$HOME"
PIDS=() BPID=
own_pid() { sed 's/.*-//' <<<"$(readlink "$W/own/SingletonLock")"; }
cleanup() {
  [ -n "$BPID" ] && kill "$BPID" 2>/dev/null
  P=$(own_pid); [ -n "$P" ] && kill "$P" 2>/dev/null
  for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null; done
  for _ in 1 2 3 4 5; do rm -rf "$W" 2>/dev/null && break; sleep 1; done
}
trap cleanup EXIT
echo '{"fakename":{"host":"127.0.0.4:'$SITE'","home":"http://127.0.0.4:'$SITE'/?names=1","input":"#prompt","reply":".reply","user":".user"}}' >"$W/sites.json"
wait_port() { for _ in $(seq 100); do (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null && return 0; sleep 0.2; done; echo "nothing on port $1"; return 1; }
start_bridge() {
  qjsm "$HERE/../chat-bridge.js" --port "$CDP" --profile "$W/own" --listen "$BRIDGE" --idle 1 --timeout 8 serve >>"$W/bridge.log" 2>&1 </dev/null &
  BPID=$!
  wait_port "$BRIDGE"
}
stop_bridge() { kill "$BPID"; wait "$BPID" 2>/dev/null; BPID=; }
rc=0
check() { if jq -e -s "$2" <<<"$R" >/dev/null 2>&1; then echo "ok   $1"; else echo "FAIL $1: ${R:0:300}"; rc=1; fi; }
ask() { R=$(curl -s -m 60 "http://127.0.0.1:$BRIDGE/v1/chat/completions" -d '{"model":"fakename","messages":[{"role":"user","content":"'"$1"'"}]}'); }
health() { R=$(curl -s -m 10 "http://127.0.0.1:$BRIDGE/v1/health"); }
tabs() { curl -s "http://127.0.0.1:$1/json/list" | jq --arg p ":$SITE/" '[.[] | select(.type == "page" and (.url | contains($p)))] | length'; }

# someone's browser, on the port the bridge would take
"$CHAT_BRIDGE_BROWSER" --headless=new --remote-debugging-port="$CDP" --user-data-dir="$W/other" --no-first-run about:blank >"$W/other.log" 2>&1 &
PIDS+=($!)
qjsm "$HERE/fake-chats-server.js" "$SITE" "$HERE" >"$W/site.log" 2>&1 </dev/null &
PIDS+=($!)
wait_port "$CDP" && wait_port "$SITE" || exit 2

start_bridge
health; check "no browser before it is needed" '.[0].browser == null'
ask one; check "answers" '.[0].choices[0].message.content == "echo: one"'
health; check "started its own on the next port" ".[0].browser | .launched and .port == $((CDP + 1)) and (.profile | endswith(\"/own\")) and .running"
PID1=$(jq -r .browser.pid <<<"$R")
R=$(tabs "$CDP"); check "the other browser is left alone" '. == [0]'

stop_bridge
start_bridge
ask two; check "answers after a restart" '.[0].choices[0].message.content == "echo: two"'
health; check "the same browser is used again" ".[0].browser | .pid == $PID1 and (.launched | not)"

kill "$PID1"; for _ in $(seq 50); do kill -0 "$PID1" 2>/dev/null || break; sleep 0.2; done
ask three; check "answers after its browser was closed" '.[0].choices[0].message.content == "echo: three"'
health; check "a new one was started" ".[0].browser | .pid != $PID1 and .launched"
R=$(tabs "$CDP"); check "the other browser is still left alone" '. == [0]'

stop_bridge
P=$(own_pid); kill "$P"; for _ in $(seq 50); do kill -0 "$P" 2>/dev/null || break; sleep 0.2; done
# nothing at all on the port
PORT0=$CDP
CDP=$((CDP + 10))
start_bridge
health; check "serves without any browser running" '.[0].status == "ok" and .[0].browser == null'
ask free; check "starts its own on a free port" '.[0].choices[0].message.content == "echo: free"'
health; check "on that very port" ".[0].browser | .launched and .port == $CDP"
stop_bridge
P=$(own_pid); kill "$P"; for _ in $(seq 50); do kill -0 "$P" 2>/dev/null || break; sleep 0.2; done
CDP=$PORT0

CHAT_BRIDGE_BROWSER=/bin/false
start_bridge
ask four; check "no_browser" '.[0].error | .code == "no_browser" and .phase == "browser" and (.prompt_sent | not)'

[ $rc -ne 0 ] && { echo "--- bridge log"; tail -20 "$W/bridge.log"; }
exit $rc
