#!/bin/sh
# Named chats, errors and the conversation endpoints against the fake site, in a throwaway headless Chrome.
#
#   examples/chat-bridge/test/bind.sh [GROUP]
#
# Without GROUP the six groups of checks run side by side, each with its own Chrome, bridge, fake site,
# state and ports (the default ones plus 0, 100, ... 500).
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"

if [ $# -eq 0 ]; then
  SHELL_="$(readlink /proc/$$/exe 2>/dev/null)"
  case $- in *x*) X=-x ;; *) X= ;; esac
  OUT="$(mktemp -d)"
  n=0 rc=0 pids=
  trap 'rm -rf "$OUT"' EXIT
  trap 'kill $pids 2>/dev/null; wait; exit 130' INT TERM
  for g in chat tools page watch session limits; do
    CDP_PORT=$((${CDP_PORT:-9335} + n)) SITE_PORT=$((${SITE_PORT:-18095} + n)) BRIDGE_PORT=$((${BRIDGE_PORT:-18096} + n)) \
      "${SHELL_:-/bin/sh}" $X "$HERE/bind.sh" "$g" >"$OUT/$g" 2>&1 &
    pids="$pids $!"
    eval "pid_$g=$!"
    n=$((n + 100))
  done
  for g in chat tools page watch session limits; do
    eval "wait \$pid_$g" || rc=1
    echo "== $g"
    cat "$OUT/$g"
  done
  exit "$rc"
fi

CDP="${CDP_PORT:-9335}" SITE="${SITE_PORT:-18095}" BRIDGE="${BRIDGE_PORT:-18096}"
W="$(mktemp -d)"
PIDS=""
BPID=
NL='
'

pids_add() {
  PIDS="${PIDS}${PIDS:+$NL}$1"
}

pids_first() {
  printf '%s\n' "$PIDS" | sed -n '1p'
}

cleanup() {
  old_ifs=$IFS
  IFS=$NL
  for p in $BPID $PIDS; do
    [ -n "$p" ] && kill "$p" 2>/dev/null
  done
  IFS=$old_ifs
  wait 2>/dev/null
  for _ in 1 2 3 4 5; do rm -rf "$W" 2>/dev/null && break; sleep 1; done
}
trap cleanup EXIT
trap 'exit 130' INT TERM

URL="http://127.0.0.4:$SITE"
cat > "$W/sites.json" <<JSON
{ "\$replace": true,
  "fakenouser": { "host": "127.0.0.5:$SITE", "home": "http://127.0.0.5:$SITE/?names=1", "input": "textarea", "reply": ".reply, .answer", "rename": true, "chat": "http://127.0.0.5:$SITE/c/{id}" },
  "fakename": { "host": "127.0.0.4:$SITE", "login": "localStorage.getItem('fakeuser') && { id: localStorage.getItem('fakeuser'), name: localStorage.getItem('fakeuser') }", "home": "$URL/?names=1", "input": "textarea", "reply": ".reply, .answer", "user": ".user", "echoWait": 3, "rename": true, "chat": "$URL/c/{id}" },
  "fakeupload": { "host": "127.0.0.7:$SITE", "home": "http://127.0.0.7:$SITE/?gate=1&boot=1&drop=1", "sendFailed": "Send failed. Try again later", "ready": "?started=1", "input": "textarea", "reply": ".reply, .answer", "attach": "#up", "attachOpen": ["#menu", "#pick"], "attached": { "card": "#cards > *", "busy": ".uploading", "remove": "button", "seconds": 12 }, "capabilities": { "vision": true } },
  "fakekeeps": { "host": "127.0.0.10:$SITE", "home": "http://127.0.0.10:$SITE/?names=1", "input": "textarea", "reply": ".reply, .answer", "user": ".user", "keeps": true, "chat": "http://127.0.0.10:$SITE/c/{id}" },
  "fakedialog": { "host": "127.0.0.6:$SITE", "home": "http://127.0.0.6:$SITE/?names=1", "input": "textarea", "reply": ".reply, .answer", "user": ".user", "rename": { "entry": ".chat-item-drag-active", "more": "button[aria-label=\\"Chat Menu\\"]", "field": ".qwen-chat-comp-item-rename-modal textarea:not([aria-hidden=true])", "confirm": ".qwen-chat-comp-item-rename-modal .qwen-chat-v2-btn-black" }, "chat": "http://127.0.0.6:$SITE/c/{id}" } }
JSON
export HOME="$W/home" CHAT_BRIDGE_STATE="$W/state.json" CHAT_BRIDGE_SITES="$W/sites.json"
mkdir -p "$HOME"

# POSIX-safe TCP port check (avoids bash /dev/tcp)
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

start_bridge() {
  qjsm "$HERE/../chat-bridge.js" --attach --port "$CDP" --listen "$BRIDGE" --idle 1 --timeout 8 --clock "$W/clock" serve >>"$W/bridge.log" 2>&1 </dev/null &
  BPID=$!
  wait_port "$BRIDGE" || { cat "$W/bridge.log"; exit 2; }
}
stop_bridge() { kill "$BPID"; wait "$BPID" 2>/dev/null; BPID=; }
# page SCRIPT: run it in the site's tab
# tab_url HOST: the address of the newest tab on 127.0.0.HOST
tab_url() { curl -s "http://127.0.0.1:$CDP/json/list" | jq -r --arg p "http://127.0.0.$1:$SITE/" '[.[] | select(.type == "page" and (.url | startswith($p)))][0].url // empty'; }
page() { qjsm "$HERE/../chat-bridge.js" --attach --port "$CDP" --url "$(tab_url 4)" eval "$1"; }

"${CHROME:-google-chrome}" --headless=new --remote-debugging-port="$CDP" --user-data-dir="$W/p" --no-first-run about:blank >"$W/chrome.log" 2>&1 &
pids_add "$!"
qjsm "$HERE/fake-chats-server.js" "$SITE" "$HERE" "$W/clock" >"$W/site.log" 2>&1 </dev/null &
pids_add "$!"
wait_port "$CDP" && wait_port "$SITE" || exit 2
start_bridge

rc=0
# check NAME EXPR: jq EXPR over $R must hold
check() {
  if printf '%s' "$R" | jq -es "$2" >/dev/null 2>&1; then echo "ok   $1"; else echo "FAIL $1: $(printf '%s' "$R" | head -c 600)"; rc=1; fi
}
# ask CHAT STREAM MESSAGES-JSON [curl options]: sets R (body) and H (headers)
ask() {
  chat=$1 stream=$2 msgs=$3
  shift 3
  if [ -n "$chat" ]; then
    R=$(curl -s -m 60 -D "$W/h" "http://127.0.0.1:$BRIDGE/v1/chat/completions" -H "x-chat-bridge-chat: $chat" "$@" -d "{\"model\":\"fakename\",\"stream\":$stream,\"messages\":$msgs}")
  else
    R=$(curl -s -m 60 -D "$W/h" "http://127.0.0.1:$BRIDGE/v1/chat/completions" "$@" -d "{\"model\":\"fakename\",\"stream\":$stream,\"messages\":$msgs}")
  fi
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
api() {
  path=$1
  [ "$#" -gt 0 ] && shift
  curl -s -m 60 "http://127.0.0.1:$BRIDGE/v1/conversations$path" "$@"
}
title_of() { page "JSON.parse(localStorage.getItem('fakechats')).find(c => c.id == '$1').title" | jq -r .; }
box() { page "document.getElementById('prompt').value" | jq -r .; }
draft() { page "document.getElementById('prompt').value = '$1'" >/dev/null; }
now() { date +%s; }
# a tab of the site for `page`, in a group that starts with it
open_tab() { ask new false '[{"role":"user","content":"open a tab"}]'; }

group_chat() {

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
a4=$(jq -cn --arg c "$(printf 'w%02d\n' $(seq 30) | paste -sd' ')" '{role:"assistant",content:$c}')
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
# a page that does not fit the journal: typed all the same, not scrolled back and rewritten first
J="$HOME/.cache/chat-bridge/watch/$NEW.json"
jq '.turns |= map(.text = "elsewhere " + .text)' "$J" >"$J.new" && mv "$J.new" "$J"
a1=$(jq -c '{role:"assistant",content:(.turns[1].text | ltrimstr("elsewhere "))}' "$J")
R=$(api "/$NEW" -X DELETE); check "delete" '.[0] == {"id":"'"$NEW"'","object":"conversation.deleted","deleted":true}'
R=$(api "/$NEW"); check "gone" '.[0].error.code == "not_found"'

# blocks, complete and the cursor of a completion (doc/PLANNER.md)
ask new false '[{"role":"user","content":"block please"}]'
BID=$(printf '%s' "$R" | jq -r .chat_bridge.chat.id)
CUR=$(printf '%s' "$R" | jq -r .chat_bridge.turns.cursor)
check "a completion reports the reply's cursor" '.[0].chat_bridge.turns.cursor | test("^c_[0-9]+$")'
R=$(api "/$BID/watch?after=c_0&wait=0&model=fakename"); check "watch: blocks and complete" '.[0].data | length == 2 and all(.complete == true and (.blocks | length > 0 and all(.type and (.closed | type) == "boolean")))'
R=$(api "/$BID/watch?after=$CUR&wait=0&model=fakename"); check "watch: nothing after the reply's cursor" '.[0].data == []'
R=$(api "/$BID/items?order=asc&model=fakename"); check "items: blocks and complete" '.[0].data | length == 2 and all(.complete == true and (.blocks | type) == "array")'
R=$(api "/$BID/items?order=asc&scroll=0&model=fakename"); check "items: without scrolling" '.[0].data | length == 2'
check "items: a chat the bridge made reaches its start, without a gap" '.[0] | .reaches_start == true and .gaps == 0'
R=$(api "/$BID/watch?after=$CUR&wait=0&scroll=0&model=fakename"); check "watch: without scrolling" '.[0].data == [] and (.[0].behind | not)'
R=$(curl -s -m 60 "http://127.0.0.1:$BRIDGE/v1/chat/completions" -H "x-chat-bridge-chat: new" -d '{"model":"fakename","stream":true,"stop":["w05"],"messages":[{"role":"user","content":"[[medium]]"}]}' | sed -n 's/^data: {/{/;/^{/p')
CUT=$(printf '%s' "$R" | jq -rs '.[-1].chat_bridge.chat.id')
R=$(api "/$CUT/watch?after=c_0&wait=0&model=fakename"); check "watch: a cut reply is not complete" '.[0].data | map(select(.role == "assistant")) | length == 1 and .[0].complete == false'

}

group_tools() {
# a tool round: the page's call is recognised as the one the client holds
TOOLS='"tools":[{"type":"function","function":{"name":"get_weather","parameters":{"type":"object","properties":{"city":{"type":"string"}}}}}],'
tool() { R=$(curl -s -m 60 -D "$W/h" "http://127.0.0.1:$BRIDGE/v1/chat/completions" -H "x-chat-bridge-chat: $1" -d "{\"model\":\"fakename\",$TOOLS\"messages\":$2}"); H=$(tr -d '\r' <"$W/h"); }
uw='{"role":"user","content":"weather [[tool]]"}'
tool new "[$uw]"
check "new: a tool call" '.[0].choices[0].message.tool_calls[0].function.name == "get_weather"'
TID=$(header x-chat-bridge-chat-id)
KEEP=$R; R="\"$(header x-chat-bridge-chat-name)\""; check "the answer names the designator" '.[0] | test("^cb-[0-9a-f]{6}$")'; R=$KEEP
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

# the sidebar title follows the session name
named() { R=$(title_of "$1" | jq -R .); check "$3" '.[0] | test("^'"$2"'$")'; }
ask new true "[$u1]" -H "x-session-name: sess-a" -H "x-session-id: key-1"
SID=$(header x-chat-bridge-chat-id)
[ -n "$SID" ] || SID=$(printf '%s' "$R" | jq -rs '.[-1].chat_bridge.chat.id')
named "$SID" "sess-a" "a new chat is named after the session name"
ask new false "[$u1]" -H "x-session-id: key-2"
SID=$(header x-chat-bridge-chat-id)
named "$SID" "key-2" "without a name, after the session id"
ask new false "[$u1]"
SID=$(header x-chat-bridge-chat-id)
named "$SID" "cb-[0-9a-f]{6}" "without either, the designator alone"
ask "$SID" false "[$u1,$a1,$u2]" -H "x-session-name: sess-b"
named "$SID" "sess-b" "a bare title gets the name later"
ask "$SID" false "[$u1,$a1,$u2,$a2,{\"role\":\"user\",\"content\":\"three\"}]" -H "x-session-name: sess-c"
named "$SID" "sess-c" "a renamed session renames its chat"
ask "$TID" false "[$uw,$CALL,$RESULT,$a5,{\"role\":\"user\",\"content\":\"after forgetting\"},{\"role\":\"assistant\",\"content\":\"echo: after forgetting\"},{\"role\":\"user\",\"content\":\"more\"}]" -H "x-session-name: sess-d"
R=$(title_of "$TID" | jq -R .); check "an adopted chat ignores the session name" ". == [$TITLE]"

# a site with a rename dialog and a late sidebar, like qwen
R=$(curl -s -m 60 -D "$W/h" "http://127.0.0.1:$BRIDGE/v1/chat/completions" -H "x-session-name: dlg" -d "{\"model\":\"fakedialog\",\"messages\":[$u1]}")
H=$(tr -d '\r' <"$W/h")
DID=$(header x-chat-bridge-chat-name)
dialog_page() { qjsm "$HERE/../chat-bridge.js" --attach --port "$CDP" --url "$(tab_url 6)" eval "$1"; }
dialog_title() { dialog_page "JSON.parse(localStorage.getItem('fakechats'))[0].title + (document.querySelector('.qwen-chat-comp-item-rename-modal') ? ' [dialog open]' : '')"; }
R=$(printf '%s' "$(header x-chat-bridge-warning)" | jq -R .); check "rename dialog: no warning" '. == [] or .[0] == ""'
R=$(dialog_title); check "rename dialog: confirmed and closed" ".[0] == \"$DID\""
DCONV=$(chats "?model=fakedialog" | jq -r '.data[0].conversation')
dialog_page "location.href = '/?names=1'" >/dev/null
api "/$DCONV" -d '{"metadata":{"title":"retitled by hand"}}' >/dev/null
R=$(dialog_title); check "rename dialog: retitled after a page load" '.[0] == "retitled by hand"'

# a refused prompt is typed again when the same turn is asked again
ask new false '[{"role":"user","content":"start"}]'
RID=$(header x-chat-bridge-chat-id)
s1='{"role":"user","content":"start"},{"role":"assistant","content":"echo: start"}'
for m in deaf limit; do
  t="[$s1,{\"role\":\"user\",\"content\":\"[[$m]] [[once]] again\"}]"
  [ "$m" = deaf ] && page "localStorage.setItem('fakeignore', 1)" >/dev/null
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

# a turn the site never stored is typed again, not waited for. Without a reply in time (lost one) and with the
# bridge noticing it by itself (lost two)
ask new false '[{"role":"user","content":"start"}]'
LID=$(header x-chat-bridge-chat-id)
l="$(printf '{"role":"user","content":"start"},{"role":"assistant","content":"echo: start"}')"
for m in one two; do
  t="[$l,{\"role\":\"user\",\"content\":\"[[lost]] $m\"}]"
  if [ "$m" = one ]; then
    ask "$LID" false "$t" -H "x-chat-bridge-timeout: 2"
    check "lost $m: reply_timeout" '.[0].error.code == "reply_timeout"'
  else
    ask "$LID" false "$t"
    check "lost $m: prompt_not_accepted" '.[0].error | .code == "prompt_not_accepted" and .prompt_sent == false'
  fi
  stop_bridge
  rm -f "$CHAT_BRIDGE_STATE" # the cooldown
  start_bridge
  ask "$LID" false "$t"
  check "lost $m: the retry is typed and answered" '.[0].choices[0].message.content | startswith("echo:")'
  l="$l,{\"role\":\"user\",\"content\":\"[[lost]] $m\"},{\"role\":\"assistant\",\"content\":\"echo: [[lost]] $m\"}"
done

# a client without a reply of its own is told at once, the chat is not waited out nor scrolled back
T0=$(now)
ask "$LID" false '[{"role":"user","content":"a new planner"}]'
check "no last reply: chat_ahead" '.[0].error | .code == "chat_ahead" and (.turns | length > 0)'
R=$(($(now) - T0)); check "no last reply: at once" '.[0] < 8'

# a client that leaves while its request waits for the chat: nothing typed, no error of the bridge's own
N=$(typed)
curl -s -m 4 "http://127.0.0.1:$BRIDGE/v1/chat/completions" -H "x-chat-bridge-chat: $LID" -d "{\"model\":\"fakename\",\"messages\":[$l,{\"role\":\"user\",\"content\":\"[[slow]] busy\"}]}" >/dev/null &
LEFT=$!
sleep 2
curl -s -m 1 "http://127.0.0.1:$BRIDGE/v1/chat/completions" -H "x-chat-bridge-chat: $LID" -d "{\"model\":\"fakename\",\"messages\":[$l,{\"role\":\"user\",\"content\":\"queued\"}]}" >/dev/null
wait "$LEFT"
sleep 3
R=$(typed); check "left while queued: not typed" ". == [$N + 1]"
R=$(jq -Rn '[inputs | select(test("cannot read property|is not defined"))] | length' "$W/bridge.log"); check "left while queued: no error in the bridge" '. == [0]'

# a person's message answered while ours is lost, and a crowded site
ask "" false '[{"role":"user","content":"[[taken]] mine"}]'
check "their reply is not ours" '.[0].error.code == "prompt_not_accepted"'
ask "" false '[{"role":"user","content":"[[crowded]] mine"}]'
check "too many people: rate_limit" '.[0].error | .code == "rate_limit_exceeded" or (.message | test("Too many people"))'
stop_bridge
rm -f "$CHAT_BRIDGE_STATE" # the cooldown
start_bridge

}

group_page() {
open_tab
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

# a list that keeps every turn and empties the off-screen ones: scrolled back, each comes once
keeps() { R=$(curl -s -m 90 -D "$W/h" "http://127.0.0.1:$BRIDGE/v1/chat/completions" "$@"); H=$(tr -d '\r' <"$W/h"); }
keeps -H 'x-chat-bridge-chat: new' -d '{"model":"fakekeeps","messages":[{"role":"user","content":"k1"}]}'
KID=$(header x-chat-bridge-chat-id)
h=$(turn k1)
for n in 2 3 4 5 6; do
  keeps -H "x-chat-bridge-chat: $KID" -d "{\"model\":\"fakekeeps\",\"messages\":[$h,{\"role\":\"user\",\"content\":\"k$n\"}]}"
  h="$h,$(turn k$n)"
done
keeps -H "x-chat-bridge-chat: $KID" -d "{\"model\":\"fakekeeps\",\"messages\":[$(turn k1),{\"role\":\"user\",\"content\":\"k9\"}]}"
check "emptied turns: each once" '.[0].error | .code == "chat_ahead" and [.turns[].content] == [range(2;7) as $n | "k\($n)", "echo: k\($n)"]'

# a chat made by hand: typed into the page, unknown to the bridge
hand() { page "(() => { const b = document.getElementById('prompt'); b.value = '$1'; b.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true })); })()" >/dev/null; sleep 1.5; }
page "location.href = '/?names=1'" >/dev/null
sleep 1
hand "by hand one"
hand "by hand two"
HID=$(page "location.pathname.slice(3)" | tr -d '"')
api() {
  path=$1
  [ "$#" -gt 0 ] && shift
  curl -s -m 90 -D "$W/h" "http://127.0.0.1:$BRIDGE/v1/conversations$path" "$@"
  H=$(tr -d '\r' <"$W/h")
}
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
T0=$(now)
R=$(api "/$HCONV/items?order=asc&limit=2"); check "a slow history read is not cut" '.[0].data[0].content[0].text == "by hand one"'
NOW=$(now)
R=$((NOW - T0)); check "it was slow" '.[0] >= 16'
page "localStorage.removeItem('fakeboot')" >/dev/null

# text a person left in the input box is set aside for a send and put back, never typed over or sent along
# one tab, the bridge's
curl -s -X PUT "http://127.0.0.1:$CDP/json/new?about:blank" >/dev/null
for t in $(curl -s "http://127.0.0.1:$CDP/json/list" | jq -r --arg p ":$SITE/" '.[] | select(.type == "page" and (.url | contains($p))) | .id'); do
  curl -s "http://127.0.0.1:$CDP/json/close/$t" >/dev/null
done
sleep 1
ask new false '[{"role":"user","content":"draft one"}]'
DID=$(header x-chat-bridge-chat-id)
D2='[{"role":"user","content":"draft one"},{"role":"assistant","content":"echo: draft one"},{"role":"user","content":"draft two"}]'
draft 'my own\n\nwords'
T=$(typed)
ask "$DID" false "$D2"
check "sent without the person's text" '.[0].choices[0].message.content == "echo: draft two"'
R=$(box | jq -Rs .); check "which is back, with its line breaks" '. == ["my own\n\nwords\n"]'
R=$(typed); check "one prompt was sent" ". == [$((T + 1))]"
D2="[$(turn 'draft one'),$(turn 'draft two'),{\"role\":\"user\",\"content\":\"draft three\"}]"
draft 'my own words'
ask new false '[{"role":"user","content":"elsewhere"}]'
check "another chat takes another tab" '.[0].choices[0].message.content == "echo: elsewhere"'
# `page` looks at the newest tab, close that one again
NID=$(header x-chat-bridge-chat-id)
for t in $(curl -s "http://127.0.0.1:$CDP/json/list" | jq -r --arg id "$NID" '.[] | select(.url | contains($id)) | .id'); do curl -s "http://127.0.0.1:$CDP/json/close/$t" >/dev/null; done
sleep 1
R=$(box | jq -R .); check "the typed text survives it" '. == ["my own words"]'
draft ''
ask "$DID" false "$D2"
check "the next turn goes into the free box" '.[0].choices[0].message.content == "echo: draft three"'

}

group_watch() {
open_tab
# the fake page's control API (doc/PLANNER.md section 6) and the bridge's --clock
control() { curl -s -X POST "$URL/control" -d "$1" >/dev/null; }
control '{"replies":[{"match":"scripted","text":"as the script says","delay_ms":1500,"chunks":3}]}'
ask new false '[{"role":"user","content":"a scripted one"}]'
check "a scripted reply" '.[0].choices[0].message.content == "as the script says"'
R=$(curl -s "$URL/log"); check "the log has the prompt" '.[0] | map(.text) | index("a scripted one") != null'
# the site's tab is the only one: the limit must not close the browser with it
for t in $(curl -s "http://127.0.0.1:$CDP/json/list" | jq -r --arg p "$URL/" '.[] | select(.type == "page" and (.url | startswith($p) | not)) | .id'); do curl -s "http://127.0.0.1:$CDP/json/close/$t" >/dev/null; done
control '{"replies":[],"clock":4000000000,"limits":{"window":{"count":1,"seconds":600}}}'
ask new false '[{"role":"user","content":"window one"}]'
check "first send of the window" '.[0].choices[0].message.content == "echo: window one"'
ask new false '[{"role":"user","content":"window two"}]'
check "the second is over quota" '.[0].error.code == "rate_limit_exceeded"'
ask new false '[{"role":"user","content":"window three"}]'
check "cooldown: not sent again" '.[0].error.code == "rate_limit_exceeded"'
sleep 1
R=$(curl -s "http://127.0.0.1:$CDP/json/list" | jq '[.[] | select(.type == "page") | .url]'); check "the browser keeps a blank tab" '.[0] == ["about:blank"]'
# a tab of no site: the steps below close tabs themselves
curl -s -X PUT "http://127.0.0.1:$CDP/json/new?data:text/html,keep" >/dev/null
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

# watch (doc/PLANNER.md section 1)
watch() { R=$(curl -s -m 60 -H 'x-chat-bridge-idle: 2' "http://127.0.0.1:$BRIDGE/v1/conversations/$WID/watch?$1"); }
cur() { printf '%s' "$R" | jq -rs '.[-1].cursor'; }
person() { control "{\"user_turn\":\"$1\",\"chat\":\"$WID\"}"; }
# said NAME: after the last cursor until the reply to NAME is in, all turns collected into R
said() {
  all='[]'
  end=$(($(now) + 30))
  while [ "$(now)" -lt "$end" ]; do
    watch "after=$C&wait=10"
    C=$(cur)
    all=$(printf '%s\n%s' "$all" "$R" | jq -sc '.[0] + .[1].data')
    printf '%s' "$all" | jq -e --arg t "$1" 'any(.[]; .role == "assistant" and (.content[0].text | contains($t)))' >/dev/null && break
  done
  R=$all
}

ask new false '[{"role":"user","content":"watch one"}]'
WID=$(header x-chat-bridge-chat-id)
IDS=$(printf '%s' "$R" | jq -cs '[.[-1].chat_bridge.turns | .user, .assistant]')
R=$IDS; check "a completion says which turns it made" '.[0] | length == 2 and all(.[]; startswith("turn_"))'
watch 'after=c_0&wait=0'
check "watch has them, typed by the bridge" ".[0].data | map(.id) == $IDS and map(.origin) == [\"bridge\",\"bridge\"] and map(.content[0].text) == [\"watch one\",\"echo: watch one\"]"
watch ''; C=$(cur); check "without a cursor: the one of now" '.[0] | .data == [] and (.cursor | test("^c_[0-9]+$"))'
T0=$(now); watch "after=$C&wait=3"; check "nothing new: empty after the wait" ".[0].data == [] and .[0].cursor == \"$C\""
NOW=$(now); R=$((NOW - T0)); check "it waited" '.[0] >= 3 and .[0] < 8'
watch 'after=c_5&wait=0'; check "unknown cursor" '.[0].error | .code == "cursor_expired" and (.cursor | test("^c_"))'

person "a person asks"
said "a person asks"
check "a person's turn and its reply" '.[0] | map(.role) == ["user","assistant"] and map(.origin) == ["user","user"] and .[1].content[0].text == "echo: a person asks"'

control "{\"box\":\"half typed\",\"chat\":\"$WID\"}" # any tab would take it otherwise
for _ in $(seq 15); do sleep 1; watch "after=$C&wait=0"; printf '%s' "$R" | jq -e .input_held >/dev/null && break; done
check "input_held" '.[0].input_held == true'
page "document.getElementById('prompt').value = ''" >/dev/null

person "[[slow]] long one"
said "w240"
check "a reply still growing is not delivered" '.[0] | [.[] | select(.role == "assistant")] | length == 1 and (.[0].content[0].text | endswith("w240"))'

page "[...document.querySelectorAll('.reply, .answer')].at(-1).textContent = 'regenerated answer'; 0" >/dev/null
LAST=$(curl -s "http://127.0.0.1:$BRIDGE/v1/conversations/$WID/watch?after=c_0&wait=0" | jq -r '.data[-1].id')
said "regenerated answer"
check "a changed reply replaces the earlier one" ".[0][-1].replaces == \"$LAST\""

# a completion and a watch at the same time: neither waits for the other
control '{"replies":[{"match":"take your time","text":"done at last","delay_ms":5000}]}'
H0='{"role":"user","content":"watch one"},{"role":"assistant","content":"echo: watch one"}'
page "localStorage.setItem('log:' + location.pathname, ''); location.reload()" >/dev/null; sleep 2
control '{"replies":[{"match":"take your time","text":"done at last","delay_ms":5000}]}'
ask new false '[{"role":"user","content":"quick"}]'
WID=$(header x-chat-bridge-chat-id)
watch ''; C=$(cur)
(curl -s "http://127.0.0.1:$BRIDGE/v1/chat/completions" -H "x-chat-bridge-chat: $WID" -d '{"model":"fakename","messages":[{"role":"user","content":"quick"},{"role":"assistant","content":"echo: quick"},{"role":"user","content":"take your time"}]}' >"$W/slow.json") &
SLOW=$!
sleep 1.5
T0=$(now); watch "after=$C&wait=1"; check "watch during a completion answers from the journal" '.[0].generating == true and .[0].data == []'
NOW=$(now); R=$((NOW - T0)); check "on time" '.[0] <= 3'
wait "$SLOW"
R=$(cat "$W/slow.json"); check "the completion was not held up" '.[0].choices[0].message.content == "done at last"'
IDS=$(printf '%s' "$R" | jq -c '[.chat_bridge.turns | .user, .assistant]')
watch "after=$C&wait=0"; check "its turns, same ids" ".[0].data | map(.id) == $IDS"
C=$(cur)
ask "$WID" false '[{"role":"user","content":"quick"},{"role":"assistant","content":"echo: quick"},{"role":"user","content":"take your time"}]'
check "the same turn asked again: same ids" "[.[0].chat_bridge.turns | .user, .assistant] == $IDS"
watch "after=$C&wait=0"; check "and nothing new to watch" '.[0].data == []'

# a prompt the site refused is still the bridge's
control '{"replies":[],"clock":4100000000,"limits":{"window":{"count":1,"seconds":60}}}'
H1='{"role":"user","content":"quick"},{"role":"assistant","content":"echo: quick"},{"role":"user","content":"take your time"},{"role":"assistant","content":"done at last"}'
ask "$WID" false "[$H1,{\"role\":\"user\",\"content\":\"one more\"}]"
ask "$WID" false "[$H1,{\"role\":\"user\",\"content\":\"one more\"},{\"role\":\"assistant\",\"content\":\"echo: one more\"},{\"role\":\"user\",\"content\":\"refused one\"}]"
check "refused by the site" '.[0].error.code == "rate_limit_exceeded"'
# the refused bubble is the last turn: it comes after the others, once it sat for the idle time
all='[]'
for _ in 1 2 3; do watch "after=$C&wait=10"; C=$(cur); all=$(printf '%s\n%s' "$all" "$R" | jq -sc '.[0] + .[1].data'); done
R=$all; check "a refused prompt is the bridge's" '.[0] | map(select(.content[0].text == "refused one") | .origin) == ["bridge"]'
control '{"limits":{},"clock":4100000700}'

# a restart keeps ids and cursors, and turns made meanwhile arrive
watch 'after=c_0&wait=0'; C=$(cur); OLD=$(printf '%s' "$R" | jq -c '.data | map(.id)')
stop_bridge
curl -s -X PUT "http://127.0.0.1:$CDP/json/new?$URL/c/$WID" >/dev/null
sleep 2
person "while you were away"
sleep 3
start_bridge
said "while you were away"
check "turns made while the bridge was down" '.[0] | map(.content[0].text) | map(select(. != "refused one")) == ["while you were away","echo: while you were away"]'
watch 'after=c_0&wait=0'; check "earlier ids are unchanged" ".[0].data | map(.id)[0:$(echo "$OLD" | jq length)] == $OLD"

# a virtual list shows four messages: more turns than that between two calls, and two alike
page "localStorage.setItem('fakevirtual', '1')" >/dev/null
ask new false '[{"role":"user","content":"virtual"}]'
WID=$(header x-chat-bridge-chat-id)
watch ''; C=$(cur)
for t in "again" "again" "third" "fourth"; do person "$t"; sleep 2; done
said "echo: fourth"
check "all turns of a virtual list, none twice" '.[0] | map(.content[0].text) == ["again","echo: again","again","echo: again","third","echo: third","fourth","echo: fourth"]'
page "localStorage.removeItem('fakevirtual')" >/dev/null

# refused, then asked again with no watch in between
control '{"clock":4200000000,"limits":{"window":{"count":1,"seconds":60}}}'
ask new false '[{"role":"user","content":"retry one"}]'
WID=$(header x-chat-bridge-chat-id)
watch 'after=c_0&wait=0'; C=$(cur)
H2='{"role":"user","content":"retry one"},{"role":"assistant","content":"echo: retry one"},{"role":"user","content":"retry two"}'
ask "$WID" false "[$H2]"
check "refused" '.[0].error.code == "rate_limit_exceeded"'
control '{"limits":{},"clock":4200000700}'
ask "$WID" false "[$H2]"
check "asked again" '.[0].choices[0].message.content == "echo: retry two"'
IDS=$(printf '%s' "$R" | jq -c '[.chat_bridge.turns | .user, .assistant]')
sleep 3; watch "after=$C&wait=5"
check "the refused bubble once as the bridge's, then the completion's ids" ".[0].data | (map(.origin) | unique) == [\"bridge\"] and length == 3 and (map(.id)[1:]) == $IDS"

# the reply takes too long, watch lists the prompt, the request is repeated
control '{"replies":[{"match":"too long","text":"came late","delay_ms":12000}]}'
C=$(cur)
H3="$H2,{\"role\":\"assistant\",\"content\":\"echo: retry two\"},{\"role\":\"user\",\"content\":\"too long\"}"
ask "$WID" false "[$H3]"
check "timed out" '.[0].error.code | . == "reply_timeout" or . == "reply_truncated"'
watch "after=$C&wait=1"; C=$(cur); U=$(printf '%s' "$R" | jq -rs '.[-1].data[0].id')
sleep 5
ask "$WID" false "[$H3]"
check "repeated: the reply, the prompt keeps its id" ".[0].choices[0].message.content == \"came late\" and .[0].chat_bridge.turns.user == \"$U\""
watch 'after=c_0&wait=0'; check "one user turn" '.[0].data | map(select(.content[0].text == "too long")) | length == 1'
control '{"replies":[]}'

# a chat made by hand: its first cursor leaves nothing old to come
page "localStorage.setItem('fakechats', JSON.stringify([...JSON.parse(localStorage.getItem('fakechats')), { id: 'abc123def456', title: 'by hand' }])); localStorage.setItem('log:/c/abc123def456', '<div class=\"user\">old question</div><div class=\"reply\">old answer</div>'); 0" >/dev/null
WID=abc123def456
R=$(curl -s "http://127.0.0.1:$BRIDGE/v1/conversations/$WID/watch?model=fakename" -H 'x-chat-bridge-idle: 2'); check "adopted: a cursor" '.[0] | .data == [] and (.cursor | test("^c_"))'
C=$(cur); watch "after=$C&wait=8"; check "nothing old comes after it" '.[0].data == []'

# a client that goes away: the poll stops, a closed tab is not opened again
curl -s -m 1 "http://127.0.0.1:$BRIDGE/v1/conversations/$WID/watch?after=$C&wait=60" >/dev/null
tabs_of() { curl -s "http://127.0.0.1:$CDP/json/list" | jq -r --arg id "$WID" '.[] | select(.type == "page" and (.url | contains($id))) | .id'; }
sleep 1
for t in $(tabs_of); do curl -s "http://127.0.0.1:$CDP/json/close/$t" >/dev/null; done
sleep 4
R=$(tabs_of | wc -l); check "the poll ended with the client" '.[0] == 0'

# a site that shows no user turns
ask_nouser() { R=$(curl -s "http://127.0.0.1:$BRIDGE/v1/chat/completions" -H "x-chat-bridge-chat: $1" -d "{\"model\":\"fakenouser\",\"messages\":$2}"); }
ask_nouser new '[{"role":"user","content":"n one"}]'
NID=$(printf '%s' "$R" | jq -r .chat_bridge.chat.id)
ask_nouser "$NID" '[{"role":"user","content":"n one"},{"role":"assistant","content":"echo: n one"},{"role":"user","content":"n two"}]'
R=$(curl -s "http://127.0.0.1:$BRIDGE/v1/conversations/$NID/watch?after=c_0&wait=3" -H 'x-chat-bridge-idle: 1')
check "no user selector: each turn once" '.[0].data | map(.content[0].text) == ["n one","echo: n one","n two","echo: n two"]'

R=$(curl -s -X DELETE "http://127.0.0.1:$BRIDGE/v1/conversations/$WID"); check "delete drops the record" '.[0].deleted'
R=$(ls "$HOME/.cache/chat-bridge/watch" | wc -l); check "and its journal, not the others" '.[0] >= 1'

}

group_session() {
open_tab
# nothing is typed before the page has started (fakeupload drops it then); an upload is checked before the prompt goes (see doc/SPEC.md, Attachments)
PNG="data:image/png;base64,iVBORw0KGgo="
upload() { R=$(curl -s -m 60 "http://127.0.0.1:$BRIDGE/v1/chat/completions" -d "{\"model\":\"fakeupload\",\"messages\":[{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"$1\"},{\"type\":\"file\",\"file\":{\"filename\":\"$2\",\"file_data\":\"$PNG\"}}]}]}"); }
upload "look at it" ok.png
check "the file is picked, uploaded and then sent" '.[0].choices[0].message.content | contains("[files: ok.png")'
upload "and this" stuck.png
check "an upload that does not finish fails the request" '.[0].error | .code == "prompt_not_accepted" and .prompt_sent == false and (.message | contains("did not finish uploading stuck.png"))'
R=$(curl -s -m 60 "http://127.0.0.1:$BRIDGE/v1/chat/completions" -d '{"model":"fakeupload","messages":[{"role":"user","content":"[[sendfail]]"}]}')
check "a send the page could not do is a refusal, not a timeout" '.[0].error | .code == "prompt_not_accepted" and .prompt_sent == false and (.message | contains("Send failed"))'

# "new" starts a session over: the new chat is the one later requests of the name go into
over() { ask "$1" false "$2" -H "x-session-name: over"; }
over "" "[$u1]"; O1=$(header x-chat-bridge-chat-id)
over new "[$u1]"; O2=$(header x-chat-bridge-chat-id)
R=$(jq -n --arg a "$O1" --arg b "$O2" '$a != "" and $b != "" and $a != $b'); check "new starts another chat for the session" '.[0] == true'
over "" "[$u1,$a1,$u2]"; O3=$(header x-chat-bridge-chat-id)
R=$(jq -n --arg a "$O3" --arg b "$O2" '$a == $b'); check "the new chat is the chat of the session" '.[0] == true'

# a reply still growing at the timeout of a chat that is not strict: what there is, marked as cut
cut() { ask "" "$1" '[{"role":"user","content":"slow [[parts]]"}]' -H "x-session-name: $2" -H "x-chat-bridge-timeout: 1"; }
cut false cut-a
check "a reply cut by the timeout says so" '.[0] | .choices[0].finish_reason == "length" and .chat_bridge.complete == false and (.choices[0].message.content | contains("second") | not)'
sleep 3
cut true cut-b
check "streamed: a reply cut by the timeout says so" '([.[].choices[0].finish_reason // empty] == ["length"]) and .[-1].chat_bridge.complete == false'
sleep 3

# a session (x-session-name, no chat named): one chat and one tracked tab, see doc/DESIGN.md
# the fake sidebar does not scroll: with the chats of the checks above, a new entry's menu is off the page
page "localStorage.removeItem('fakechats')" >/dev/null
own() { ask "" false "$1" -H "x-session-name: planner"; }
n_tabs() { curl -s "http://127.0.0.1:$CDP/json" | jq '[.[] | select(.type == "page")] | length'; }
tab_of() { curl -s "http://127.0.0.1:$BRIDGE/v1/tabs" | jq -c '[.data[] | select(.session == "planner")]'; }
own "[$u1]"
PID1=$(header x-chat-bridge-chat-id)
R="\"$(header x-chat-bridge-chat-name)\""; check "a session chat is named by the session" '.[0] == "planner"'
R=$(title_of "$PID1" | jq -R .); check "and titled with the name alone" '.[0] == "planner"'
CHATS=$(n_chats)
own "[$u1,{\"role\":\"assistant\",\"content\":\"not what the page shows\"},$u2]"
R="\"$(header x-chat-bridge-chat-id)\""; check "a diverging history stays in the chat" ".[0] == \"$PID1\""
TABS=$(n_tabs)
curl -s -m 2 "http://127.0.0.1:$BRIDGE/v1/chat/completions" -H "x-session-name: planner" -d "{\"model\":\"fakename\",\"messages\":[$u1,$a1,$u2,$a2,{\"role\":\"user\",\"content\":\"[[slow]] dropped\"}]}" >/dev/null
own "[$u1,$a1,$u2,$a2,{\"role\":\"user\",\"content\":\"instead\"}]"
check "after an abort the next turn is answered" '.[0].choices[0].message.content == "echo: instead"'
R="\"$(header x-chat-bridge-chat-id)\""; check "in the same chat" ".[0] == \"$PID1\""
R=$(n_tabs); check "and the same tab" ".[0] == $TABS"
R=$(n_chats); check "no chat was added" ".[0] == $CHATS"
R=$(tab_of); check "the tab is tracked with its session and chat" '.[0] | length == 1 and (.[0].url | contains("'"$PID1"'")) and .[0].alive'

# the same without a session: the tab stays in the chat of the history
b1='{"role":"user","content":"plain one"}'; c1='{"role":"assistant","content":"echo: plain one"}'
ask "" false "[$b1]"
CHATS=$(n_chats); TABS=$(n_tabs)
curl -s -m 2 "http://127.0.0.1:$BRIDGE/v1/chat/completions" -d "{\"model\":\"fakename\",\"messages\":[$b1,$c1,{\"role\":\"user\",\"content\":\"[[slow]] dropped\"}]}" >/dev/null
ask "" false "[$b1,$c1,{\"role\":\"user\",\"content\":\"plain instead\"}]"
check "after an abort without a session the next turn is answered" '.[0].choices[0].message.content == "echo: plain instead"'
R=$(n_chats); check "and adds no chat" ".[0] == $CHATS"
R=$(n_tabs); check "and no tab" ".[0] == $TABS"
stop_bridge
start_bridge
own "[$u1,$a1,{\"role\":\"user\",\"content\":\"after a restart\"}]"
R="\"$(header x-chat-bridge-chat-id)\""; check "a restarted bridge keeps the chat" ".[0] == \"$PID1\""
R=$(tab_of); check "and one record for its tab" '.[0] | length == 1'

# a session without a record finds its chat by title, and takes over an open tab of the site that nobody uses
PID1_CHATS=$(n_chats)
C="$HOME/.cache/chat-bridge/chats.json"; jq '[.[] | select(.id != "planner")]' "$C" >"$W/c.json" && mv "$W/c.json" "$C"
stop_bridge
start_bridge
own "[$u1,$a1,{\"role\":\"user\",\"content\":\"records lost\"}]"
R="\"$(header x-chat-bridge-chat-id)\""; check "a chat is found by its title in the sidebar" ".[0] == \"$PID1\""
stop_bridge
curl -s -X PUT "http://127.0.0.1:$CDP/json/new?http://127.0.0.4:$SITE/?names=1" >/dev/null
sleep 1
rm -rf "$HOME/.cache/chat-bridge/tabs"
start_bridge
IDLE=$(curl -s "http://127.0.0.1:$CDP/json" | jq -c '[.[] | select(.type == "page" and (.url | startswith("http://127.0.0.4:'"$SITE"'"))) | .id]')
TABS=$(n_tabs)
ask "" false "[$u1]" -H "x-session-name: taker"
R=$(n_tabs); check "an unused tab of the site is taken over, none is opened" ".[0] == $TABS"
R=$(curl -s "http://127.0.0.1:$BRIDGE/v1/tabs" | jq -c "[.data[] | select(.session == \"taker\") | .target] | inside($IDLE)"); check "the session has that tab" '.[0]'
stop_bridge
R=$(n_tabs); check "a tab taken over stays open when the bridge ends" ".[0] == $TABS"
start_bridge

# restart: the same process starts again on the same port, after the reply in flight, and the session keeps its tab
starts() { grep -c 'chat-bridge: http' "$W/bridge.log"; }
target() { curl -s "http://127.0.0.1:$BRIDGE/v1/tabs" | jq -r '.data[] | select(.session == "again") | .target'; }
ask "" false "[$u1]" -H "x-session-name: again"
TABS=$(n_tabs) TAB=$(target) N=$(starts)
( ask "" false "[$u1,$a1,$u2]" -H "x-session-name: again"; echo "$R" >"$W/drain.json" ) &
ASK=$!
sleep 0.5
cmd() { qjsm "$HERE/../chat-bridge.js" --listen "$BRIDGE" "$1" 2>&1; }
R=$(cmd status); check "status of the running bridge" ".[0] | .pid == $BPID and .port == $BRIDGE and .pending == 1"
kill -USR1 "$BPID"
sleep 0.3
R=$(starts); check "SIGUSR1 does nothing" ".[0] == $N"
R=$(cmd restart); check "restart answers" ".[0].ok == true"
wait "$ASK"
R=$(cat "$W/drain.json"); check "the reply in flight is finished first" '.[0].choices[0].message.content | length > 0'
for _ in $(seq 50); do [ "$(starts)" -gt "$N" ] && break; sleep 0.2; done
R=$(starts); check "restart starts the bridge again" ".[0] == $((N + 1))"
if kill -0 "$BPID" 2>/dev/null; then echo "ok   under the same PID"; else echo "FAIL under the same PID"; rc=1; fi
ask "" false "[$u1,$a1,$u2,$a1,$u1]" -H "x-session-name: again"
R="\"$(target)\""; check "the session keeps its tab" ".[0] == \"$TAB\""
R=$(n_tabs); check "no tab is added by the restart" ".[0] == $TABS"

# a streamed reply, for the "~" lines of the log
ask "" true "[$u1]" -H "x-session-name: streamed"
# serve logs by default under $HOME, without the prompts
LOG="$HOME/.cache/chat-bridge/bridge.log"
for e in 'tab recorded' 'chat recorded' 'send typed' 'reply done' 'tab restart'; do
  R=$(grep -c " $e" "$LOG"); check "logged: $e" '.[0] > 0'
done
for e in '>' '<' '~'; do
  R=$(grep -c " http #[0-9]* $e" "$LOG"); check "logged: http $e" '.[0] > 0'
done
# the payload lines of an event are indented below it
http_text() { awk -v want="$1" '/^[^ ]/ { http = $2 == "http" } http == want' "$LOG"; }
R=$(http_text 1 | grep -c 'records lost'); check "the request body is logged" '.[0] > 0'
R=$(http_text 0 | grep -c 'records lost'); check "no prompt text outside the http events" '.[0] == 0'

# the browser goes away
BROWSER_PID=$(pids_first)
CONV=$(chats | jq -r --arg id "$PID1" '[.data[] | select(.url | endswith($id))][0].conversation')
api "/$CONV/items" >/dev/null
kill "$BROWSER_PID"; wait "$BROWSER_PID" 2>/dev/null
ask "$PID1" false "[$u1,$a1,$u2]"
check "browser_unreachable" '.[0].error | .code == "browser_unreachable" and .phase == "browser"'
R=$(api "/$CONV/items"); check "history from the copy without a browser" '.[0].data | length > 0'
kill "$BPID"
for _ in $(seq 30); do kill -0 "$BPID" 2>/dev/null || break; sleep 0.2; done
if kill -0 "$BPID" 2>/dev/null; then echo "FAIL the bridge does not exit without its browser"; kill -9 "$BPID"; rc=1; else echo "ok   the bridge exits without its browser"; fi
wait "$BPID" 2>/dev/null
BPID=

}

group_limits() {
open_tab
control() { curl -s -X POST "$URL/control" -d "$1" >/dev/null; }
limits() { R=$(curl -s "http://127.0.0.1:$BRIDGE/v1/limits?model=fakename"); }
say() { ask new false "[{\"role\":\"user\",\"content\":\"$1\"}]"; }

limits; check "limits: start values" '.[0].data[0] | .site == "fakename" and .gap_s.source == "start" and .blocked == null and .window.limit == null'
control '{"clock":3999990000,"limits":{"cut_at":30}}'
say "this message is cut by the page after thirty characters or so"
check "a cut message" '.[0] | .chat_bridge.sent.truncated == true and .chat_bridge.sent.read_chars < .chat_bridge.sent.chars'

control '{"clock":4000000000,"limits":{"max_chars":40}}'
say "a prompt that is longer than the forty characters the page takes"
check "too long for the site" '.[0].error | .code == "context_length_exceeded" and .max_chars > 0 and .prompt_sent == false'
limits; check "the length is learned" '.[0].data[0].max_chars | .source == "learned" and .value < 64'
say "a prompt that is longer than the forty characters the page takes"
check "a learned length refuses before typing" '.[0].error | .code == "context_length_exceeded" and .max_chars > 0'

control '{"limits":{"gap_s":60}}'
say "gap one"
say "gap two"
check "the site says too fast" '.[0].error.code == "too_fast"'
limits; check "the gap is learned" '.[0].data[0] | .gap_s.source == "learned" and .blocked == "too_fast" and .next_send_at != null'
control '{"clock":4000000100}'
say "gap three"
check "sent after the gap" '.[0].choices[0].message.content == "echo: gap three"'
say "gap four"
check "inside the learned gap nothing is typed" '.[0].error | .code == "too_fast" and .retry_after > 0 and .prompt_sent == false'

control '{"clock":4000002000,"limits":{},"notice":"model_switched"}'
say "which model"
check "a switched model" '.[0].chat_bridge.model | has("before") and has("after")'
CID=$(header x-chat-bridge-chat-id)

control '{"clock":4000003000,"notice":null}'
R=$(curl -s -X DELETE "http://127.0.0.1:$BRIDGE/v1/conversations/$CID/chat?confirm=wrong1&model=fakename")
check "delete: the id must be confirmed" '.[0].error.code == "confirm_mismatch"'
R=$(curl -s -m 60 -X DELETE "http://127.0.0.1:$BRIDGE/v1/conversations/$CID/chat?confirm=$CID&model=fakename")
check "delete: the chat is deleted" '.[0] | .deleted == true and .object == "conversation.chat.deleted"'
R=$(page "JSON.parse(localStorage.getItem('fakechats')).map(c => c.id)" | jq -c .); check "delete: gone from the site" ".[0] | index(\"$CID\") == null"
R=$(chats "?model=fakename"); check "delete: the record is dropped" ".[0].data | map(.url) | all(endswith(\"$CID\") | not)"

control '{"clock":4000004000,"notice":"captcha"}'
sleep 3
say "behind the challenge"
check "verification_required" '.[0].error | .code == "verification_required" and .prompt_sent == false'
limits; check "limits: blocked by a verification" '.[0].data[0].blocked == "verification"'
control '{"notice":null}'
sleep 3
say "after the challenge"
check "goes on after the challenge" '.[0].choices[0].message.content == "echo: after the challenge"'

# two logins of one site: a used up one does not close the site for the other
login() { page "localStorage.setItem('fakeuser', '$1')" >/dev/null; }
control '{"clock":4000010000}'
login one
say "[[limit]] as one"
check "a quota refusal names the login" '.[0].error | .code == "rate_limit_exceeded" and (.login | test("^[0-9a-f]{8}$")) and .reset_at > 4000010000'
ONE=$(printf '%s' "$R" | jq -r .error.login)
say "one again"
check "the used up login is refused" ".[0].error | .code == \"rate_limit_exceeded\" and .login == \"$ONE\" and .prompt_sent == false"
login two
limits; check "limits: the switch is seen" ".[0].data[0] | .login != \"$ONE\" and (.logins | map(select(.limited)) | map(.login) == [\"$ONE\"]) and (.logins | map(select(.current)) | map(.name) == [\"two\"])"
say "as two"
check "the other login goes on" '.[0].choices[0].message.content == "echo: as two"'
login one
say "back as one"
check "switched back: refused again" ".[0].error | .login == \"$ONE\" and .prompt_sent == false"
login two
say "two again"
check "and on again" '.[0].choices[0].message.content == "echo: two again"'
}

"group_$1"

[ "$rc" -ne 0 ] && { echo "--- bridge log"; tail -20 "$W/bridge.log"; }
exit "$rc"