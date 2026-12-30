#!/bin/sh
# send, read and eval naming their chat with --id or --url, against the fake site in a throwaway headless Chrome.
#
#   examples/chat-bridge/test/cli.sh
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
CDP="${CDP_PORT:-9336}" SITE="${SITE_PORT:-18097}"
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

is "send --url opens the page" "echo: first" "$(cli --url "$HOMEURL" send first)"
ONE=$(urls | head -1)
is "the chat has an address" "/c/" "$ONE"
cat > "$HOME/.cache/chat-bridge/chats.json" <<JSON
[{ "site": "fake", "url": "$ONE", "id": "cb-aaaaaa", "title": "my chat" }]
JSON
is "send --id by title" "echo: second" "$(cli --id 'my chat' send second)"
is "the tab showing it is used" 1 "$(urls | wc -l)"
is "a second chat" "echo: other" "$(cli --url "$HOMEURL" send other)"
is "read --id by designator" "echo: second" "$(cli --id cb-aaaaaa read)"
is "read --url" "echo: second" "$(cli --url "$ONE" read)"
is "read N gives prompts and replies" "[user: second|assistant: echo: second|]" "[$(cli --url "$ONE" read 2 | grep . | tr '\n' '|')]"
is "read N beyond the start" "user: first" "$(cli --url "$ONE" read 99)"
is "read A-B" "[user: second|]" "[$(cli --url "$ONE" read 2-2 | grep . | tr '\n' '|')]"
is "read B-A is the same" "[user: first|assistant: echo: first|]" "[$(cli --url "$ONE" read 4-3 | grep . | tr '\n' '|')]"
is "read -j" '{"role":"user","content":"second"}|{"role":"assistant","content":"echo: second"}|' "$(cli --url "$ONE" -j read 2 | tr '\n' '|')"
is "read --ndjson alone" '{"role":"assistant","content":"echo: second"}' "$(cli --url "$ONE" --ndjson read)"
is "read of no number" "read takes N or A-B" "$(cli --url "$ONE" read x)"
is "read of two arguments" "read takes one argument" "$(cli --url "$ONE" read 3 4)"
cli --url "$ONE" eval "location.href = 'about:blank'" >/dev/null
sleep 1
is "a chat no tab shows is opened" "echo: second" "$(cli --id 'my chat' read)"

err() { cli2 "$@" 2>&1 >/dev/null; }
cli2() { timeout 60 qjsm "$HERE/../chat-bridge.js" --attach --port "$CDP" --idle 1 --timeout 8 "$@"; }
is "stdout is the reply alone" "[echo: third]" "[$(cli2 --url "$ONE" send third 2>/dev/null)]"
is "the log goes to stderr" "send typed" "$(err --url "$ONE" send fourth)"
is "--log: nothing on stderr" "[]" "[$(err --log "$W/cli.log" --url "$ONE" send fifth)]"
is "--log: written to the file" "send typed" "$(cat "$W/cli.log")"
is "no bridge.log without serve" "[]" "[$(ls "$HOME/.cache/chat-bridge/bridge.log" 2>/dev/null)]"

is "neither --id nor --url" "one of --id NAME or --url URL" "$(cli read)"
is "both" "one of --id NAME or --url URL" "$(cli --id x --url "$ONE" read)"
is "unknown name" "no recorded chat" "$(cli --id nothing read)"
is "unknown host" "no site has this host" "$(cli --url http://example.invalid/c/123456 read)"
cat > "$HOME/.cache/chat-bridge/chats.json" <<JSON
[{ "site": "fake", "url": "$ONE", "title": "twice" }, { "site": "fake", "url": "${ONE}x", "title": "twice" }]
JSON
is "a name of two chats" "use --url" "$(cli --id twice read)"
exit "$rc"
