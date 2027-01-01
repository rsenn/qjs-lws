#!/bin/sh
# Three logins of one site, a browser profile each (doc/PLANNER.md, "Rotating logins"): the bridge moves to the next
# profile when one is out of quota. Needs google-chrome (or $CHROME), qjsm, curl, jq; headless, no logins touched.
HERE=$(cd "$(dirname "$0")" && pwd)
W=$(mktemp -d)
CDP=${CDP:-9385} SITE=${SITE:-18125} BRIDGE=${BRIDGE:-18126}
export HOME="$W/home" CHAT_BRIDGE_STATE="$W/state.json" CHAT_BRIDGE_SITES="$W/sites.json" CHAT_BRIDGE_BROWSER_ARGS=--headless=new
export CHAT_BRIDGE_BROWSER="${CHROME:-$(command -v google-chrome)}"
mkdir -p "$HOME"
PIDS= BPID=

cleanup() {
  [ -n "$BPID" ] && kill "$BPID" 2>/dev/null
  # the bridge closes its tabs first: a browser killed under it is started again
  t0=$(date +%s%N)
  for _ in $(seq 60); do kill -0 "$BPID" 2>/dev/null || break; sleep 0.5; done
  kill -0 "$BPID" 2>/dev/null && { echo "FAIL the bridge did not exit on SIGTERM"; kill -9 "$BPID"; } || echo "exit after $(( ($(date +%s%N) - t0) / 1000000 )) ms"
  for d in p1 p2 p3; do
    lock=$(readlink "$W/$d/SingletonLock" 2>/dev/null) && kill "${lock##*-}" 2>/dev/null
  done
  [ -n "$PIDS" ] && kill $PIDS 2>/dev/null
  for _ in 1 2 3 4 5; do rm -rf "$W" 2>/dev/null && break; sleep 1; done
}
trap cleanup EXIT

URL="http://127.0.0.4:$SITE/" PLAIN="http://127.0.0.5:$SITE/" SESS="http://127.0.0.6:$SITE/?names=1"
cat >"$W/sites.json" <<JSON
{ "\$replace": true,
  "fakerot": { "host": "127.0.0.4:$SITE", "home": "$URL", "input": "#prompt", "reply": ".reply", "user": ".user",
    "login": "localStorage.getItem('who') ? { id: localStorage.getItem('who'), name: localStorage.getItem('who') } : null" },
  "fakeplain": { "host": "127.0.0.5:$SITE", "home": "$PLAIN", "input": "#prompt", "reply": ".reply", "user": ".user" },
  "fakesess": { "host": "127.0.0.6:$SITE", "home": "$SESS", "input": "#prompt", "reply": ".reply", "user": ".user", "chat": "http://127.0.0.6:$SITE/c/{id}" } }
JSON

qjsm "$HERE/fake-chats-server.js" "$SITE" "$HERE" >"$W/site.log" 2>&1 </dev/null &
PIDS=$!
for _ in $(seq 50); do curl -s -o /dev/null "$URL" && break; sleep 0.2; done

# page PROFILE JS: run JS on the site in that profile
page() { qjsm "$HERE/../chat-bridge.js" --port "$CDP" --profile "$W/$1" --url "$URL" eval "$2" >/dev/null 2>&1; sleep 1; }
page p1 "localStorage.setItem('who', 'alice')"
page p2 "localStorage.setItem('who', 'bob')"
page p3 "localStorage.setItem('who', 'carol')"

qjsm "$HERE/../chat-bridge.js" --port "$CDP" --profile "$W/p1" --also-profile "$W/p2" --also-profile "$W/p3" --listen "$BRIDGE" --idle 1 --timeout 8 serve >"$W/bridge.log" 2>&1 </dev/null &
BPID=$!
for _ in $(seq 50); do curl -s -o /dev/null "http://127.0.0.1:$BRIDGE/v1/models" && break; sleep 0.2; done

rc=0
check() {
  if printf '%s' "$R" | jq -es "$2" >/dev/null 2>&1; then echo "ok   $1"; else echo "FAIL $1: $(printf '%s' "$R" | head -c 600)"; rc=1; fi
}
ask() { R=$(curl -s -m 90 "http://127.0.0.1:$BRIDGE/v1/chat/completions" -d "{\"model\":\"fakerot\",\"messages\":[{\"role\":\"user\",\"content\":\"$1\"}]}"); }
limits() { R=$(curl -s -m 60 "http://127.0.0.1:$BRIDGE/v1/limits"); }
now_in() { limits; check "$1" ".[0].data[0].logins | map(select(.current)) | .[0] | .name == \"$2\" and (.profile | endswith(\"/$3\"))"; }

ask one; check "served by the first login" '.[0].choices[0].message.content == "echo: one"'
now_in "in the first profile" alice p1
page p1 "localStorage.setItem('fakelimited', '1')"
ask two; check "the first used up: served all the same" '.[0].choices[0].message.content == "echo: two"'
now_in "by the second" bob p2
page p2 "localStorage.setItem('fakelimited', '1')"
ask three; check "the second used up: served" '.[0].choices[0].message.content == "echo: three"'
now_in "by the third" carol p3
page p3 "localStorage.setItem('fakelimited', '1')"
ask four; check "all used up: refused with a reset time" '.[0].error | .code == "rate_limit_exceeded"'
limits; check "all three shown as limited" '.[0].data[0].logins | length == 3 and all(.limited)'

# a site that does not say who is signed in moves by profile, on its own
plain() { R=$(curl -s -m 90 "http://127.0.0.1:$BRIDGE/v1/chat/completions" -d "{\"model\":\"fakeplain\",\"messages\":[{\"role\":\"user\",\"content\":\"$1\"}]}"); }
plain five; check "another site still in the first profile" '.[0].choices[0].message.content == "echo: five"'
qjsm "$HERE/../chat-bridge.js" --port "$CDP" --profile "$W/p1" --url "$PLAIN" eval "localStorage.setItem('fakelimited', '1')" >/dev/null 2>&1; sleep 1
plain six; check "no login probe: used up there, served all the same" '.[0].choices[0].message.content == "echo: six"'
R=$(curl -s -m 60 "http://127.0.0.1:$BRIDGE/v1/limits?model=fakeplain")
check "by the second profile" '.[0].data[0].logins | map(select(.current)) | .[0].profile | endswith("/p2")'

# a chat the bridge has no record of is found in the profile that holds it, and stays that profile's
CHAT=0123456789ab
qjsm "$HERE/../chat-bridge.js" --port "$CDP" --profile "$W/p2" --url "$SESS" eval "localStorage.setItem('fakechats', JSON.stringify([{ id: '$CHAT', title: 'bobs' }])); localStorage.setItem('log:/c/$CHAT', '<div class=user>hi</div><div class=reply>echo: hi</div>')" >/dev/null 2>&1; sleep 1
held() { R=$(curl -s -m 90 "http://127.0.0.1:$BRIDGE/v1/chat/completions" -H "x-chat-bridge-chat: http://127.0.0.6:$SITE/c/$CHAT" -d "{\"model\":\"fakesess\",\"messages\":[$1]}"); }
held '{"role":"user","content":"hi"},{"role":"assistant","content":"echo: hi"},{"role":"user","content":"seven"}'
check "a chat of the second profile is found there" '.[0].choices[0].message.content == "echo: seven"'
n=$(grep -c profile_search "$HOME/.cache/chat-bridge/bridge.log")
R=$(curl -s -m 90 "http://127.0.0.1:$BRIDGE/v1/chat/completions" -d '{"model":"fakesess","messages":[{"role":"user","content":"eight"}]}')
check "a new chat goes to the first profile meanwhile" '.[0].choices[0].message.content == "echo: eight"'
held '{"role":"user","content":"seven"},{"role":"assistant","content":"echo: seven"},{"role":"user","content":"nine"}'
check "and the chat goes on in its own" '.[0].choices[0].message.content == "echo: nine"'
R=$(printf '[%s,%s]' "$n" "$(grep -c profile_search "$HOME/.cache/chat-bridge/bridge.log")")
check "without searching again" '.[0][0] > 0 and .[0][0] == .[0][1]'

[ "$rc" = 0 ] || { echo "--- bridge log"; tail -40 "$W/bridge.log"; }
exit $rc
