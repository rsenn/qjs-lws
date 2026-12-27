#!/bin/bash
# Named chats, errors and the conversation endpoints against the fake site, in a throwaway headless Chrome.
#
#   examples/chat-bridge/test/bind.sh
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
CDP="${CDP_PORT:-9335}" SITE="${SITE_PORT:-18095}" BRIDGE="${BRIDGE_PORT:-18096}"
W="$(mktemp -d)"
PIDS=()
BPID=
cleanup() {
  for p in $BPID "${PIDS[@]}"; do kill "$p" 2>/dev/null; done
  wait 2>/dev/null
  for _ in 1 2 3 4 5; do rm -rf "$W" 2>/dev/null && break; sleep 1; done
}
trap cleanup EXIT

URL="http://127.0.0.4:$SITE"
cat > "$W/sites.json" <<JSON
{ "\$replace": true,
  "fakename": { "host": "127.0.0.4:$SITE", "home": "$URL/?names=1", "input": "textarea", "reply": ".reply, .answer", "user": ".user", "rename": true, "chat": "$URL/c/{id}" } }
JSON
export HOME="$W/home" CHAT_BRIDGE_STATE="$W/state.json" CHAT_BRIDGE_SITES="$W/sites.json"
mkdir -p "$HOME"

wait_port() { for _ in $(seq 100); do (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null && return 0; sleep 0.2; done; echo "nothing on port $1" >&2; return 1; }
start_bridge() {
  qjsm "$HERE/../chat-bridge.js" --attach --port "$CDP" --listen "$BRIDGE" --idle 1 --timeout 8 --clock "$W/clock" serve >>"$W/bridge.log" 2>&1 </dev/null &
  BPID=$!
  wait_port "$BRIDGE" || { cat "$W/bridge.log"; exit 2; }
}
stop_bridge() { kill "$BPID"; wait "$BPID" 2>/dev/null; BPID=; }
# page SCRIPT: run it in the site's tab
page() { qjsm "$HERE/../chat-bridge.js" --attach --port "$CDP" --site fakename eval "$1"; }

"${CHROME:-google-chrome}" --headless=new --remote-debugging-port="$CDP" --user-data-dir="$W/p" --no-first-run about:blank >"$W/chrome.log" 2>&1 &
PIDS+=($!)
qjsm "$HERE/fake-chats-server.js" "$SITE" "$HERE" "$W/clock" >"$W/site.log" 2>&1 </dev/null &
PIDS+=($!)
wait_port "$CDP" && wait_port "$SITE" || exit 2
start_bridge

rc=0
# check NAME EXPR: jq EXPR over $R must hold
check() {
  if printf '%s' "$R" | jq -es "$2" >/dev/null 2>&1; then echo "ok   $1"; else echo "FAIL $1: $(printf '%s' "$R" | head -c 600)"; rc=1; fi
}
# ask CHAT STREAM MESSAGES-JSON [curl options]: sets R (body) and H (headers)
ask() {
  local chat=$1 stream=$2 msgs=$3
  shift 3
  R=$(curl -s -m 60 -D "$W/h" "http://127.0.0.1:$BRIDGE/v1/chat/completions" ${chat:+-H "x-chat-bridge-chat: $chat"} "$@" -d "{\"model\":\"fakename\",\"stream\":$stream,\"messages\":$msgs}")
  H=$(tr -d '\r' <"$W/h")
  [ "$stream" = true ] && R=$(printf '%s\n' "$R" | sed -n 's/^data: {/{/;/^{/p')
}
header() { printf '%s\n' "$H" | sed -n "s/^$1: //Ip"; }
chats() { curl -s "http://127.0.0.1:$BRIDGE/v1/chats${1:-}"; }
n_chats() { page "JSON.parse(localStorage.getItem('fakechats')).length"; }
typed() { page "document.querySelectorAll('.user').length"; }

u1='{"role":"user","content":"hello one"}'
a1='{"role":"assistant","content":"echo: hello one"}'
u2='{"role":"user","content":"hello two"}'
a2='{"role":"assistant","content":"echo: hello two"}'

ask "" true "[$u1]"
R=$(chats); check "a streamed request is recorded and named" '.[0].data | length == 1 and (.[0].title | startswith("cb-"))'

ask new true "[$u1]"
check "new: streamed reply names the chat" '.[-1].chat_bridge.chat.url | test("/c/")'
ID=$(printf '%s' "$R" | jq -rs '.[-1].chat_bridge.chat.id')
CURL=$(printf '%s' "$R" | jq -rs '.[-1].chat_bridge.chat.url')

BEFORE=$(n_chats)
stop_bridge
start_bridge
ask "$ID" false "[$u1,$a1,$u2]"
check "continues the chat after a restart" '.[0].choices[0].message.content == "echo: hello two"'
[ "$(header x-chat-bridge-chat-url)" = "$CURL" ] && echo "ok   chat url header" || { echo "FAIL chat url header: $H"; rc=1; }
R=$(n_chats); check "no new chat" ". == [$BEFORE]"
R=$(typed); check "only the new turn was typed" '. == [2]'

ask "$CURL" false "[$u1,{\"role\":\"assistant\",\"content\":\"something else\"},$u2]"
check "chat_mismatch" '.[0].error | .code == "chat_mismatch" and .prompt_sent == false and .phase == "verify" and (.chat.url | length > 0)'
ask "$CURL" false "[$u1,$a1,{\"role\":\"user\",\"content\":\"three\"}]"
check "chat_ahead with both turns" '.[0].error | .code == "chat_ahead" and .turns == [{"role":"user","content":"hello two"},{"role":"assistant","content":"echo: hello two"}]'
R=$(typed); check "a refused request types nothing" '. == [2]'

page "localStorage.setItem('fakelate', 3000); location.href = '/?names=1'" >/dev/null
ask "$ID" true "[$u1,$a1,$u2,$a2,{\"role\":\"user\",\"content\":\"late page\"}]"
check "waits for a page that renders late" '[.[].choices[0].delta.content // empty] | join("") == "echo: late page"'
page "localStorage.removeItem('fakelate')" >/dev/null
a3='{"role":"assistant","content":"echo: late page"}'
H3="$u1,$a1,$u2,$a2,{\"role\":\"user\",\"content\":\"late page\"},$a3"

M='{"role":"user","content":"[[medium]]"}'
ask "$ID" false "[$H3,$M]" -H "x-chat-bridge-timeout: 1"
check "reply_truncated" '.[0].error | .code == "reply_truncated" and .prompt_sent == true'
N=$(typed)
ask "$ID" false "[$H3,$M]"
check "the same turn reads the reply" '.[0].choices[0].message.content | endswith("w30")'
R=$(typed); check "without typing it again" ". == [$N]"

MUTE='{"role":"user","content":"[[mute]]"}'
a4=$(jq -cn --arg c "$(seq -f 'w%02g' 30 | paste -sd' ')" '{role:"assistant",content:$c}')
ask "$ID" true "[$H3,$M,$a4,$MUTE]" -H "x-chat-bridge-timeout: 2"
check "reply_timeout" '.[0].error | .code == "reply_timeout" and .prompt_sent == true and .phase == "reply"'

ask "000000000000" false "[$u1]"
check "chat_not_found" '.[0].error | .code == "chat_not_found" and .prompt_sent == false'
ask "http://127.0.0.4:$SITE/c/999999999999" false "[$u1]"
check "chat_not_found by URL" '.[0].error.code == "chat_not_found"'
ask "http://example.org/c/123456789" false "[$u1]"
check "invalid_chat" '.[0].error.code == "invalid_chat"'

page "localStorage.setItem('fakelogin', 1)" >/dev/null
stop_bridge
start_bridge
ask "$ID" false "[$u1,$a1,$u2]"
check "login_required" '.[0].error | .code == "login_required" and .phase == "login" and .prompt_sent == false'
page "localStorage.removeItem('fakelogin'); location.href = '/?names=1'" >/dev/null
# the login refusal is a cooldown of 30 s: forget it instead of waiting
stop_bridge
rm -f "$CHAT_BRIDGE_STATE"
start_bridge

# the cached records
R=$(chats "?model=fakename"); check "/v1/chats?model=" '.[0] | .object == "list" and (.data | length == 2 and all(.id and .url and .model == "fakename" and .conversation))'
R=$(chats "?model=nope"); check "unknown model" '.[0].error.code == "model_not_found"'
CONV=$(chats | jq -r --arg u "$CURL" '.data[] | select(.url == $u) | .conversation')
api() { curl -s -m 60 "http://127.0.0.1:$BRIDGE/v1/conversations$1" "${@:2}"; }
R=$(api "/$CONV"); check "retrieve" '.[0] | .object == "conversation" and (.created_at | type) == "number" and .metadata.model == "fakename"'
R=$(api "/$CONV/items?order=asc&limit=2"); check "items" '.[0] | .object == "list" and .has_more and .data[0].content[0] == {"type":"input_text","text":"hello one"} and .data[1].role == "assistant"'
R=$(api "/$CONV" -d '{"metadata":{"title":"my own title","k":"v"}}'); check "update renames" '.[0].metadata | .title == "my own title" and .k == "v"'
page "location.reload()" >/dev/null
sleep 1
R=$(page "[...document.querySelectorAll('#side .entry')].map(e => e.innerText)"); check "the site shows the title" '.[0] | index("my own title") != null'
pinned() { page "JSON.parse(localStorage.getItem('fakechats')).filter(c => c.pinned).length"; }
R=$(api "/$CONV" -d '{"metadata":{"pinned":"true"}}'); check "pin" '.[0].metadata.pinned == "true"'
R=$(pinned); check "the site shows it pinned" '. == [1]'
R=$(api "/$CONV" -d '{"metadata":{"pinned":"true"}}'); R=$(pinned); check "pinning twice keeps it pinned" '. == [1]'
R=$(api "/$CONV" -d '{"metadata":{"pinned":"false"}}'); R=$(pinned); check "unpin" '. == [0]'
R=$(api "" -d '{"metadata":{"model":"fakename"}}'); check "create" '.[0].id | startswith("conv_")'
NEW=$(printf '%s' "$R" | jq -r .id)
ask "$NEW" false "[$u1]"
R=$(api "/$NEW"); check "a created conversation gets its chat" '.[0].metadata.url | test("/c/")'
R=$(api "/$NEW" -X DELETE); check "delete" '.[0] == {"id":"'"$NEW"'","object":"conversation.deleted","deleted":true}'
R=$(api "/$NEW"); check "gone" '.[0].error.code == "not_found"'

# a tool round: the page's call is recognised as the one the client holds
TOOLS='"tools":[{"type":"function","function":{"name":"get_weather","parameters":{"type":"object","properties":{"city":{"type":"string"}}}}}],'
tool() { R=$(curl -s -m 60 -D "$W/h" "http://127.0.0.1:$BRIDGE/v1/chat/completions" -H "x-chat-bridge-chat: $1" -d "{\"model\":\"fakename\",$TOOLS\"messages\":$2}"); H=$(tr -d '\r' <"$W/h"); }
uw='{"role":"user","content":"weather [[tool]]"}'
tool new "[$uw]"
check "new: a tool call" '.[0].choices[0].message.tool_calls[0].function.name == "get_weather"'
TID=$(header x-chat-bridge-chat-id)
CALL=$(printf '%s' "$R" | jq -c '.choices[0].message')
RESULT=$(printf '%s' "$R" | jq -c '{role:"tool",tool_call_id:.choices[0].message.tool_calls[0].id,content:"42"}')
tool "$TID" "[$uw,$CALL,$RESULT]"
check "the tool result goes into the same chat" '.[0].choices[0].message.content | startswith("The number is 42")'

# without a record the chat is found in the sidebar, continued, and keeps its name
TCONV=$(chats | jq -r --arg id "$TID" '.data[] | select(.url | endswith($id)) | .conversation')
api "/$TCONV" -X DELETE >/dev/null
TITLE=$(page "JSON.parse(localStorage.getItem('fakechats')).find(c => c.id == '$TID').title")
page "location.href = '/?names=1'" >/dev/null
a5=$(printf '%s' "$R" | jq -c '.choices[0].message')
tool "$TID" "[$uw,$CALL,$RESULT,$a5,{\"role\":\"user\",\"content\":\"after forgetting\"}]"
check "found by id in the sidebar" '.[0].choices[0].message.content == "echo: after forgetting" or (.[0].choices[0].message.content | startswith("echo:"))'
R=$(page "JSON.parse(localStorage.getItem('fakechats')).find(c => c.id == '$TID').title"); check "an adopted chat keeps its name" ". == [$TITLE]"

ask new false '[{"role":"user","content":"[[title]] hello"}]'
check "a chat title about a limit is no rate limit" '.[0].choices[0].message.content == "echo: [[title]] hello"'

# a refused prompt is typed again when the same turn is asked again
ask new false '[{"role":"user","content":"start"}]'
RID=$(header x-chat-bridge-chat-id)
s1='{"role":"user","content":"start"},{"role":"assistant","content":"echo: start"}'
for m in deaf limit; do
  t="[$s1,{\"role\":\"user\",\"content\":\"[[$m]] [[once]] again\"}]"
  [ $m = deaf ] && page "localStorage.setItem('fakeignore', 1)" >/dev/null
  ask "$RID" false "$t"
  check "$m: refused, prompt_sent false" '.[0].error | .prompt_sent == false and (.code == "prompt_not_accepted" or .code == "rate_limit_exceeded")'
  page "localStorage.removeItem('fakeignore')" >/dev/null
  stop_bridge
  rm -f "$CHAT_BRIDGE_STATE" # the cooldown
  start_bridge
  ask "$RID" false "$t"
  check "$m: the retry is typed and answered" '.[0].choices[0].message.content | startswith("echo:")'
  s1="$s1,{\"role\":\"user\",\"content\":\"[[$m]] [[once]] again\"},{\"role\":\"assistant\",\"content\":\"echo: [[$m]] [[once]] again\"}"
done

# a list that keeps only a window of the chat on the page
page "localStorage.setItem('fakevirtual', 1)" >/dev/null
stop_bridge
start_bridge
ask new false '[{"role":"user","content":"v1"}]'
VID=$(header x-chat-bridge-chat-id)
turn() { printf '{"role":"user","content":"%s"},{"role":"assistant","content":"echo: %s"}' "$1" "$1"; }
h=$(turn v1)
for n in 2 3 4 5; do
  ask "$VID" false "[$h,{\"role\":\"user\",\"content\":\"v$n\"}]"
  check "virtual list: turn $n" ".[0].choices[0].message.content == \"echo: v$n\""
  h="$h,$(turn v$n)"
done
ask "$VID" false "[$h,{\"role\":\"user\",\"content\":\"v5\"}]"
check "virtual list: the same text again" '.[0].choices[0].message.content == "echo: v5"'
ask "$VID" false "[$(turn v1),{\"role\":\"user\",\"content\":\"v9\"}]"
check "virtual list: chat_ahead from far back" '.[0].error | .code == "chat_ahead" and [.turns[].content] == ["v2","echo: v2","v3","echo: v3","v4","echo: v4","v5","echo: v5","v5","echo: v5"]'
ask "$VID" false "[$h,{\"role\":\"user\",\"content\":\"v6\"}]"
ask "$VID" false "[$h,{\"role\":\"user\",\"content\":\"other\"}]"
check "virtual list: the turn just sent is in its place" '.[0].error | .turns[-2:] == [{"role":"user","content":"v6"},{"role":"assistant","content":"echo: v6"}]'
page "localStorage.removeItem('fakevirtual')" >/dev/null

# a chat made by hand: typed into the page, unknown to the bridge
hand() { page "(() => { const b = document.getElementById('prompt'); b.value = '$1'; b.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true })); })()" >/dev/null; sleep 1.5; }
page "location.href = '/?names=1'" >/dev/null
sleep 1
hand "by hand one"
hand "by hand two"
HID=$(page "location.pathname.slice(3)" | tr -d '"')
api() { curl -s -m 90 -D "$W/h" "http://127.0.0.1:$BRIDGE/v1/conversations$1" "${@:2}"; H=$(tr -d '\r' <"$W/h"); }
R=$(api "/$HID"); check "unrecorded id without model" '.[0].error | .code == "not_found" and (.message | test("model="))'
R=$(api "/$HID?model=fakename"); check "a hand-made chat by id" '.[0].metadata.url | test("/c/")'
HCONV=$(printf '%s' "$R" | jq -r .id)
R=$(api "/$HCONV/items?order=asc&limit=2"); check "its history, first page" '.[0] | [.data[].content[0].text] == ["by hand one","echo: by hand one"] and .has_more'
LAST=$(printf '%s' "$R" | jq -r .last_id)
R=$(api "/$HCONV/items?order=asc&limit=2&after=$LAST"); check "second page" '.[0] | [.data[].content[0].text] == ["by hand two","echo: by hand two"] and (.has_more | not)'
R=$(api "/$HCONV/items?after=msg_nope"); check "unknown after" '.[0].error.code == "invalid_value"'
hand "typed later"
R=$(api "/$HCONV/items?order=asc&limit=100"); check "a later turn typed by hand shows up" '.[0].data | length == 6'
MSGS=$(printf '%s' "$R" | jq -c '[.data[] | {role, content: .content[0].text}] + [{role:"user",content:"continued"}]')
T0=$(page "JSON.parse(localStorage.getItem('fakechats')).find(c => c.id == '$HID').title")
ask "$HID" false "$MSGS"
check "the history continues the chat" '.[0].choices[0].message.content == "echo: continued"'
R=$(page "JSON.parse(localStorage.getItem('fakechats')).find(c => c.id == '$HID').title"); check "its name is kept" ". == [$T0]"
R=$(chats | jq -c --arg id "$HID" '[.data[] | select(.url | contains($id))] | length'); check "one record" '. == [1]'
R=$(api "" -d "{\"metadata\":{\"url\":\"$URL/c/$HID?from=somewhere\"}}"); check "another address of it is the same conversation" ".[0].id == \"$HCONV\""
R=$(api "" -d '{"metadata":{"url":"'"$URL"'/c/000000000001"}}'); check "an address that is no chat" '.[0].error.code == "chat_not_found"'

# a long chat behind a window of four messages
page "localStorage.setItem('fakevirtual', 1); location.href = '/?names=1'" >/dev/null
sleep 1
for n in 1 2 3 4 5 6; do hand "long $n"; done
LID=$(page "location.pathname.slice(3)" | tr -d '"')
R=$(api "/$LID/items?model=fakename&order=asc&limit=100"); check "the whole of a long chat" '.[0].data | [.[].content[0].text] == [range(1;7) as $n | "long \($n)", "echo: long \($n)"]'
page "localStorage.setItem('fakevirtual', 'nokeys'); location.href = '/?names=1'" >/dev/null
sleep 1
for n in 1 2 3 4 5 6; do hand "plain $n"; done
PID_=$(page "location.pathname.slice(3)" | tr -d '"')
R=$(api "/$PID_/items?model=fakename&order=asc&limit=100"); check "the whole of a long chat without keys" '.[0].data | [.[].content[0].text] == [range(1;7) as $n | "plain \($n)", "echo: plain \($n)"]'
page "localStorage.removeItem('fakevirtual')" >/dev/null

# a history read, a request without a body, that takes longer than the 15 s lws gives such a request by itself
page "localStorage.setItem('fakeboot', 17000)" >/dev/null
# a tab still on the chat would not load it again: close the site's tabs, the bridge opens a new one
curl -s -X PUT "http://127.0.0.1:$CDP/json/new?about:blank" >/dev/null
for t in $(curl -s "http://127.0.0.1:$CDP/json/list" | jq -r --arg p ":$SITE/" '.[] | select(.type == "page" and (.url | contains($p))) | .id'); do
  curl -s "http://127.0.0.1:$CDP/json/close/$t" >/dev/null
done
sleep 1
T0=$SECONDS
R=$(api "/$HCONV/items?order=asc&limit=2"); check "a slow history read is not cut" '.[0].data[0].content[0].text == "by hand one"'
R=$((SECONDS - T0)); check "it was slow" '.[0] >= 16'
page "localStorage.removeItem('fakeboot')" >/dev/null

# text a person left in the input box is never typed over, nor sent along
box() { page "document.getElementById('prompt').value" | jq -r .; }
draft() { page "document.getElementById('prompt').value = '$1'" >/dev/null; }
# one tab, the bridge's
curl -s -X PUT "http://127.0.0.1:$CDP/json/new?about:blank" >/dev/null
for t in $(curl -s "http://127.0.0.1:$CDP/json/list" | jq -r --arg p ":$SITE/" '.[] | select(.type == "page" and (.url | contains($p))) | .id'); do
  curl -s "http://127.0.0.1:$CDP/json/close/$t" >/dev/null
done
sleep 1
ask new false '[{"role":"user","content":"draft one"}]'
DID=$(header x-chat-bridge-chat-id)
D2='[{"role":"user","content":"draft one"},{"role":"assistant","content":"echo: draft one"},{"role":"user","content":"draft two"}]'
draft 'my own words'
T=$(typed)
ask "$DID" false "$D2"
check "input_busy" '.[0].error | .code == "input_busy" and (.prompt_sent | not) and .retry_after == 5'
R=$(box | jq -R .); check "the typed text is left" '. == ["my own words"]'
R=$(typed); check "nothing was sent" ". == [$T]"
ask new false '[{"role":"user","content":"elsewhere"}]'
check "another chat takes another tab" '.[0].choices[0].message.content == "echo: elsewhere"'
# `page` looks at the newest tab, close that one again
NID=$(header x-chat-bridge-chat-id)
for t in $(curl -s "http://127.0.0.1:$CDP/json/list" | jq -r --arg id "$NID" '.[] | select(.url | contains($id)) | .id'); do curl -s "http://127.0.0.1:$CDP/json/close/$t" >/dev/null; done
sleep 1
R=$(box | jq -R .); check "the typed text survives it" '. == ["my own words"]'
draft ''
ask "$DID" false "$D2"
check "the same turn is typed once the box is free" '.[0].choices[0].message.content == "echo: draft two"'

# the fake page's control API (doc/PLANNER.md section 6) and the bridge's --clock
control() { curl -s -X POST "$URL/control" -d "$1" >/dev/null; }
turn() { ask "$DID" false "[{\"role\":\"user\",\"content\":\"draft one\"},{\"role\":\"assistant\",\"content\":\"echo: draft one\"},{\"role\":\"user\",\"content\":\"draft two\"},{\"role\":\"assistant\",\"content\":\"echo: draft two\"}$1]"; }
control '{"replies":[{"match":"scripted","text":"as the script says","delay_ms":1500,"chunks":3}]}'
ask new false '[{"role":"user","content":"a scripted one"}]'
check "a scripted reply" '.[0].choices[0].message.content == "as the script says"'
R=$(curl -s "$URL/log"); check "the log has the prompt" '.[0] | map(.text) | index("a scripted one") != null'
# a tab of no site, so that closing a limited site's tabs does not close the browser (BUGS)
curl -s -X PUT "http://127.0.0.1:$CDP/json/new?data:text/html,keep" >/dev/null
control '{"replies":[],"clock":4000000000,"limits":{"window":{"count":1,"seconds":600}}}'
ask new false '[{"role":"user","content":"window one"}]'
check "first send of the window" '.[0].choices[0].message.content == "echo: window one"'
ask new false '[{"role":"user","content":"window two"}]'
check "the second is over quota" '.[0].error.code == "rate_limit_exceeded"'
ask new false '[{"role":"user","content":"window three"}]'
check "cooldown: not sent again" '.[0].error.code == "rate_limit_exceeded"'
R=$(curl -s "$URL/log"); check "the page never took it" '.[0] | map(.text) | index("window three") == null and index("window two") == null'
control '{"clock":4000000700}'
ask new false '[{"role":"user","content":"window four"}]'
check "the clock passed the window" '.[0].choices[0].message.content == "echo: window four"'
control '{"limits":{},"clock":null}'
control "{\"user_turn\":\"a person writes\",\"chat\":\"$(basename "$(curl -s "http://127.0.0.1:$CDP/json/list" | jq -r --arg p "$URL/c/" '[.[] | select(.url | startswith($p))][0].url')")\"}"
sleep 3
R=$(curl -s "$URL/log"); check "a person's turn reaches the page" '.[0] | map(.text) | index("a person writes") != null'
for t in $(curl -s "http://127.0.0.1:$CDP/json/list" | jq -r --arg p "$URL/" '[.[] | select(.type == "page" and (.url | startswith($p)))][1:][].id'); do curl -s "http://127.0.0.1:$CDP/json/close/$t" >/dev/null; done
sleep 1
control '{"box":"left by the control"}'
sleep 2
R=$(box | jq -R .); check "text left in the box by the control" '. == ["left by the control"]'
control '{"notice":"captcha"}'
sleep 2
R=$(page "[!!document.getElementById('challenge'), document.getElementById('prompt').hidden]" | jq -c .); check "captcha hides the box" '.[0] == [true,true]'
control '{"notice":null}'
sleep 2
R=$(page "[!!document.getElementById('challenge'), document.getElementById('prompt').hidden]" | jq -c .); check "and is lifted" '.[0] == [false,false]'
page "document.getElementById('prompt').value = ''" >/dev/null

# the browser goes away
kill "${PIDS[0]}"; wait "${PIDS[0]}" 2>/dev/null
ask "$ID" false "[$u1,$a1,$u2]"
check "browser_unreachable" '.[0].error | .code == "browser_unreachable" and .phase == "browser"'
R=$(api "/$HCONV/items"); check "history from the copy without a browser" '.[0].data | length > 0'
kill "$BPID"
for _ in $(seq 30); do kill -0 "$BPID" 2>/dev/null || break; sleep 0.2; done
if kill -0 "$BPID" 2>/dev/null; then echo "FAIL the bridge does not exit without its browser"; kill -9 "$BPID"; rc=1; else echo "ok   the bridge exits without its browser"; fi
wait "$BPID" 2>/dev/null
BPID=

[ $rc -ne 0 ] && { echo "--- bridge log"; tail -20 "$W/bridge.log"; }
exit $rc
