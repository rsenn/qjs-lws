# What the phalanx web planner needs (accepted by phalanx 2026-12-26)

Requirements: phalanx `doc/web-planner-ux.md`, "Step 2" and "Limits of the web chat". This is the contract sent to
phalanx for review; a point is decided once phalanx accepted it.

"Exists" meant in the code on 2026-12-26. Everything else is new. Times are unix seconds.

Built: the `input_busy` rule of section 1 and section 0. Not yet: watch, delete, limits, the fake page control.

Settled after the first draft:

- a completion carries `chat_bridge.turns: { user, assistant }`, the ids watch reports, and watch lists the turns the
  bridge typed too, so a reply lost in a crash is recovered and never handled twice
- an assistant turn has the `origin` of the user turn it answers
- every real send teaches the limits, only requests with `x-chat-bridge-chat` are held back; a `start` length that
  was never proven only advises
- the start values (12000 characters, 10 s) and the aging (7 days) are settings

## 0. The browser

The bridge only uses its own browser, README.md, "The browser".

## 1. Chat watch

`GET /v1/conversations/{id}/watch?after=CURSOR&wait=SEC` (long poll, SEC 0..300, default 60)

    { "object": "list",
      "data": [ { "id": "turn_<hex>", "seq": 42, "role": "user|assistant", "origin": "user|bridge",
                  "content": [ { "type": "input_text|output_text", "text": "..." } ], "chars": 1234,
                  "completed_at": 1798300000, "replaces": null, "flags": [] } ],
      "cursor": "c_42", "has_more": false,
      "input_held": false, "generating": false }

- without `after`: no turns, the cursor of now. `after=c_0`: from the first turn the bridge ever saw of this chat
- turns are journalled per chat on disk, each with an id given once, so ids and cursors survive a restart. The
  bridge delivers at least once; "handled once" is the client keeping the cursor after it handled the turns
- an unknown cursor (journal lost): 410 `cursor_expired`, `error.cursor` is the current one
- `origin: "bridge"` marks what the bridge typed itself
- a turn is complete when it has not changed for the idle time (header `x-chat-bridge-idle`, default 5 s). A turn
  edited or regenerated later comes again as a new entry with `replaces`
- nothing runs between calls: turns made meanwhile are read at the next call. A watched chat holds one tab
- errors are the existing ones: `browser_unreachable`, `login_required`, `page_changed`, `chat_not_found`
- `flags`: `model_switched`, `truncated`

The existing `.../items` stays. Its ids depend on the position, so they are no cursor.

### Never type over a person

409 `input_busy` (`prompt_sent: false`, `retry_after: 5`) when the prompt box holds text. Request header
`x-chat-bridge-input-wait: SEC` waits that long first. Text the bridge did not put there is never cleared.

## 2. Delete a chat on the site

`DELETE /v1/conversations/{id}/chat?confirm=SITE_CHAT_ID[&force=true]`

    { "id": "conv_...", "object": "conversation.chat.deleted", "deleted": true, "chat": { "id": "...", "url": "..." } }

- `confirm` must be the chat's id in its address, else 400 `confirm_mismatch`
- a chat without a `cb-` designator (made by hand) needs `force=true`, else 409 `delete_refused`
- 501 `delete_unsupported` (site has no menu the bridge can drive), 502 `delete_failed`, 404 `chat_not_found`
- success also drops the record and cached turns. `DELETE /v1/conversations/{id}` exists and drops only those
- the code for driving the menu exists (`chats.js`), run only on the fake site; qwen, chatgpt, mistral, deepai
  are expected to answer `delete_unsupported` at first

## 3. Limits

`GET /v1/limits[?model=SITE]`

    { "object": "list", "data": [ { "site": "deepseek", "account": "default",
        "max_chars": { "value": 24000, "source": "start|learned|site", "learned_at": null },
        "gap_s":     { "value": 8,     "source": "start|learned",      "learned_at": null },
        "window":    { "limit": 30, "seconds": 10800, "used": 14, "remaining": 16, "learned_at": null },
        "next_send_at": 1798300008, "reset_at": null, "blocked": null } ] }

- `blocked`: null, `too_fast`, `quota` or `verification`. Unknown values are null
- kept in the state file. The bridge cannot tell accounts apart: `--account NAME` names the key
- learned from real sends only. Raised: length by 1.25 after a send of 90 % of the value went through, gap
  lowered step by step. Lowered: length halfway to the last good size, gap doubled, window = count at the refusal
- aging (open): a learned value is relaxed one step after 7 days; a window limit after 3 windows without refusal
- start values (open): max_chars 12000 or the site's own `maxPrompt`, gap 10 s
- the bridge does not sleep by itself: a send before `next_send_at` is 429 `too_fast`; `x-chat-bridge-wait: SEC`
  lets it wait up to that long
- exists: `/v1/quota-forecast`, `/v1/providers`, `/v1/models` `max_prompt_chars`, `x-ratelimit-*`, cooldowns

## 4. Errors

| code | status | extra | state |
|---|---|---|---|
| `context_length_exceeded` | 400 | `max_chars` | code exists, learned value new |
| `too_fast` | 429 | `retry_after` | new |
| `rate_limit_exceeded` (quota used up) | 429 | `retry_after`, `reset_at` | exists, `reset_at` new |
| `verification_required` | 403 | none | new |

`verification_required`: nothing is answered or clicked; further requests for the site fail at once until the page
shows its prompt box without the challenge.

A switched model and a cut message are not errors, since a reply arrived: the completion carries

    "chat_bridge": { "chat": {...}, "model": { "before": "...", "after": "..." },
                     "sent": { "chars": 30000, "read_chars": 24000, "truncated": true } }

plus `x-chat-bridge-warning`, and the watched turn gets the flag. `truncated` is null where the site's user turns
cannot be read. The texts for too fast, verification and a switched model are not known from live sites: they
are built against the fake page and stay unverified per site until seen.

## 5. No failover for a pinned site (exists)

Routing to another site happens only for `model` `auto` or `auto:AXIS`. `SITE` or `SITE/model` is one attempt on
that site; a bound chat with `auto` is 400 `invalid_chat`. A client's own failover is not covered by this.

## 6. Fake page for tests

`test/fake-site.html` exists (markers, late render, login, slow boot, virtual list). New: a control API on
`test/fake-chats-server.js`, used by the page:

    POST /control  { "replies": [ { "match": "regex?", "text": "...", "delay_ms": 0, "chunks": 1 } ],
                     "limits": { "max_chars": 0, "cut_at": 0, "gap_s": 0, "window": { "count": 0, "seconds": 0 } },
                     "notice": null | "captcha" | "model_switched",
                     "user_turn": "text a person sends", "box": "text left in the input box",
                     "clock": 1798300000 }
    GET  /log      every prompt the page took: [ { "text": "...", "at": 1798300000 } ]

The bridge takes `--clock FILE` (unix seconds, written by the fake server) for the limits and `next_send_at`.
Idle and timeout waits stay real time.
