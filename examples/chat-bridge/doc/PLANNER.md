# What the phalanx web planner needs (accepted by phalanx 2026-12-26)

Requirements: phalanx `doc/web-planner-ux.md`, "Step 2" and "Limits of the web chat". This is the contract sent to
phalanx for review; a point is decided once phalanx accepted it.

"Exists" meant in the code on 2026-12-26. Everything else is new. Times are unix seconds.

Built: everything here (delete, limits and errors on 2026-12-30: chat-delete.js, limits.js). Delete and the notices
of a too fast send, a verification and a switched model are tried on the fake page only.

Settled after the first draft:

- a completion carries `chat_bridge.turns: { user, assistant }`, the ids watch reports, and watch lists the turns the
  bridge typed too, so a reply lost in a crash is recovered and never handled twice
- an assistant turn has the `origin` of the user turn it answers
- every real send teaches the limits, only requests with `x-chat-bridge-chat` are held back; a `start` length that
  was never proven only advises
- the start values (12000 characters, 10 s) and the aging (7 days) are settings

## 0. The browser

The bridge only uses its own browser, USAGE.md, "The browser".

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

`.../items` lists the same turns in chat order; its ids are the turn ids, no cursor.

### Blocks and complete (decided 2026-12-30, blocks.js)

Additive: each turn of `watch` and each item of `items` also carries

    "blocks": [ { "type": "text", "lang": "", "text": "...", "closed": true },
                { "type": "code", "lang": "javascript", "text": "...", "closed": true } ],
    "complete": true

- `blocks` is the text split at its markdown fences by a pure function; the text itself is unchanged. `closed: false`
  is a fence that never ended. Where the page renders the code, the bridge puts both fences back itself, so `closed`
  says nothing about a reply being cut off: `complete` does
- `complete: false`: the bridge knows the reply was cut (reply timeout, interrupted, a `stop`/`max_tokens` cut of a
  stream). A reply that the page shows longer later comes again as a new turn with `replaces`
- a client runs the tool calls of an assistant turn only if `complete` is not false
- a completion whose reply was still growing at the timeout (a chat that is not strict answers with what there is)
  says so, streamed or not: `finish_reason: "length"` and `chat_bridge.complete: false`, and no `tool_calls` are
  read from it: a half reply must not be run. A `stop`/`max_tokens` cut of the client's own is not this
- the `truncated` flag of a turn is the other direction: the site cut the prompt, not the reply
- watch treats the last turn as unfinished while the site shows its stop button, not only until the idle time
- a completion reports `chat_bridge.turns: { user, assistant, cursor }`; `cursor` is that of the assistant turn
- the id to watch is `chat_bridge.chat.id` (the site's chat id); `GET /v1/conversations/{id}?model=SITE` gives the
  `conv_` id for a chat the bridge has no record of
- open: take a Qwen turn's text from the raw markdown in the page's React props. It changes the text of every
  reply, so journals written before would no longer match and old turns would be listed again

### One cache per chat, scrolled back only to meet it (decided 2027-01-01, cache.js)

The user watches the tab, and a site reloads its history endlessly when scrolled up: a read takes no more than it
needs to meet what was read before.

- one cache per chat: the watch journal holds every turn ever seen, `.../items` is answered from it (the separate
  items copy is gone), item ids are the turn ids
- a read takes the turns on screen. If they join the cache, the new ones are added and the page is not scrolled
- else the chat is scrolled back until the turns overlap the cache, then back to the bottom (every site, DeepSeek
  too). It never waits for the site to load older history: at the top of what is loaded it stops,
  after one step more for a window that is drawn late.
  A site that keeps its elements (gemini) shows what it loaded by new ones: they are not read, and the read ends
  once the first of the turns loaded at its start has its text
- an overlap is consecutive turns agreeing in role and text, or one turn agreeing in key and text. One short turn
  alone ("ok", "continue") is none, unless it is all the cache holds or the chat is read from its first turn.
  A page that is wholly contained in the cache adds nothing and needs no overlap, whatever its length
- no overlap: the new turns are added after a gap mark (`gap_before: true` on the first of them). A later read that
  shows both sides of a gap fills it. The cache is never replaced, and the same page is not searched twice
- a chat without cache starts from what is loaded. `reaches_start: false` (items) says older turns were not read;
  it is true once a turn with key 0 was read, the bridge made the chat, or a full reload succeeded
- `?scroll=1` (items) reloads the whole chat, waiting for the site to load older history; only this reload may
  replace turns from the first one on
- `?scroll=0` (items and watch): the page is not moved at all. A page that does not join adds nothing: items warns
  with `x-chat-bridge-warning`, watch says `"behind": true`
- while a completion holds the chat, items answers at once from the cache, with `x-chat-bridge-warning`
- turns read later that are older than known ones (a filled gap, an older page) carry `backfill: true` in watch and
  items: a client does not run their tool calls. `watch` lists them after its cursor, out of chat order
- `items` also answers `reaches_start` and `gaps` (their number)

Same chat, ensured before a cache is searched or written:

- the tab's URL has the same site and chat id as the chat's record (never the title or the tab)
- checked again after every scroll step and before writing: on a change the read stops, writes nothing and fails
  with `page_changed`
- a chat with no id in its URL is not scrolled back
- the cache notes which chat it was read from; for another one it is not searched

### Never type over a person

Text in the prompt box is set aside for a send and put back after it (DESIGN.md, "Text a person left in the prompt
box"). 409 `input_busy` (`prompt_sent: false`, `retry_after: 5`) only when that is not safe: someone is typing, or
files are attached to the text. Request header `x-chat-bridge-input-wait: SEC` waits that long for the box to empty
first.

### How watch works (decided 2026-12-27, watch.js)

- journal per chat in `~/.cache/chat-bridge/watch/`, the cache behind items too; `DELETE /v1/conversations/{id}`
  drops it. A new journal numbers from the current unix seconds, so an old cursor cannot look valid: `after` is
  `c_0` or within the journal, else 410
- a turn followed by another is complete; the last one only after the idle time, counted across calls
- the page is compared with the journal by role, text (white space aside) and, where the site has them, message
  keys. Turns that are not on the page are never deletions. `replaces` needs the turn before it to match, or the
  first turn shown to be the chat's first
- a page that does not join the journal: see "One cache per chat" above
- the bridge notes a prompt before pressing Enter, so it is `origin: "bridge"` also when the site refused it or the
  bridge died. A completion adds its two turns itself and reports their ids (also when not streamed); the same turn
  asked again gets the same ids
- the chat's lock is taken for one look at a time; while a completion runs on the chat, watch answers from the
  journal with `generating: true`
- limitation: only the bridge's own tab is read. Whether a live site shows there what a person typed in another
  tab is not tried

## 2. Delete a chat on the site

`DELETE /v1/conversations/{id}/chat?confirm=SITE_CHAT_ID[&force=true]`

    { "id": "conv_...", "object": "conversation.chat.deleted", "deleted": true, "chat": { "id": "...", "url": "..." } }

- `confirm` must be the chat's id in its address, else 400 `confirm_mismatch`
- a chat without a `cb-` designator (made by hand) needs `force=true`, else 409 `delete_refused`
- 501 `delete_unsupported` (site has no menu the bridge can drive), 502 `delete_failed`, 404 `chat_not_found`
- success also drops the record and cached turns. `DELETE /v1/conversations/{id}` exists and drops only those
- the code for driving the menu exists (`chats.js`), run only on the fake site; qwen, chatgpt, mistral, deepai
  answer `delete_unsupported` (decided 2026-12-30, chat-delete.js)
- a chat that holds an image the bridge made is 409 `delete_refused`, `force` does not override it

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
- start values: max_chars 12000 or the site's own `maxPrompt`, gap 10 s. They are reported only; refused are just
  a prompt over the site's `maxPrompt` (any request), over a learned length or inside a learned gap (requests with
  `x-chat-bridge-chat`), so that prompts which work today keep working (decided 2026-12-30, limits.js)
- steps (decided 2026-12-30): a learned gap drops by 1 s after a send spaced close to it; aging takes length
  times 1.25, half the gap, window limit times 1.25
- the bridge does not sleep by itself: a send before `next_send_at` is 429 `too_fast`; `x-chat-bridge-wait: SEC`
  lets it wait up to that long
- exists: `/v1/quota-forecast`, `/v1/providers`, `/v1/models` `max_prompt_chars`, `x-ratelimit-*`, cooldowns

## Logins (decided 2026-12-30, logins.js)

A site can have several logins; a used up one must not close the site for the others.

- a site with a `login` probe (page-side JS returning `{ id, name }`; qwen so far) has its login read from the
  page. Outside the page it goes by `login`, a hash of that id, and the display name; no e-mail address is read
- a quota refusal blocks the login that was signed in. The 429 carries `login` and `reset_at`, and the site's
  cooldown remembers the login
- before refusing for a cooldown, and on `GET /v1/limits`, the bridge reads who is signed in: another login drops
  the cooldown, a login that is itself blocked is refused at once. Nothing is polled between requests
- `GET /v1/limits` entries carry `login` (current) and `logins: [ { login, name, current, limited, reset_at } ]`;
  learned limits are kept per login
- a session's chat belongs to the login that made it: under another one the session starts a new chat. A named
  chat of another login fails with `chat_not_found`, unless rotating profiles can reach it ("Rotating logins")
- the tabs stay at a limit that hit a known login, a tab is what shows the switch
- open: gemini keeps its `/u/N` rule (DESIGN.md, "Two logins of one site"), other sites have no probe yet; a
  limit that names one model is kept per model ("Limits of one model")

## Limits of one model (decided 2027-01-01, logins.js)

qwen's "You've reached the limit for Qwen3.8-Max" says nothing about the login's other models, so it must not
close the site.

- on a site with a default model (`pick.default`), a notice naming a model blocks that model for that login, not
  the login, and sets no cooldown for the site
- a new chat takes the default model; is that one limited, the first model of `pick.fallback` that is not
- a model the request names is never replaced: limited, it is answered with 429
- a continued chat keeps its model. Only if the page shows a limited one is it refused, before anything is typed
- rotating profiles prefers a login whose default model is free; only with none does a new chat fall back

## Rotating logins (decided 2026-12-30, browsers.js, rotate.js)

Several logins of a site are used one after the other. A page holds one login, so each extra login lives in a
browser profile of its own that the person signs in to once. The bridge never types a password, copies a token or
drives a sign-out.

- `--also-profile DIR` (repeatable) adds a profile after `--profile`. Its browser is found or started when a site
  first moves to it, like the bridge's own. Not with `--attach`
- a profile is one set of credentials with every site signed in. Each site moves between the profiles on its own,
  quotas are per site: one profile is its preferred one, where new chats go, kept across restarts
- the profile is chosen per request (2027-01-01): a chat goes to the profile of the login that made it, whatever
  the preferred one is. Each profile keeps its own tabs, so sessions with chats in different profiles neither
  switch each other nor close each other's tabs, and run at the same time
- a chat with no recorded login is looked for in every profile (an open tab first, then by opening it) before
  `chat_not_found`. A profile holds it if the chat opens there with turns in it
- a site cooldown means no profile has quota; what one profile has used up is its login's block
- a site without a `login` probe counts the profile as the login
- gemini's `/u/N` logins of one profile are used up before the site moves on
- it stays while its login has quota. Before a request, a used up login moves the site to the first profile in the
  given order whose login is not used up (one never seen counts as free). The tabs in the old browser stay; a
  session whose login is used up closes its own and has the conversation replayed into a new chat (see "Logins")
- a profile that is signed out is passed over for 10 minutes
- all used up: the site sits in the profile whose login resets first, so the 429 carries that time
- a request refused at the send is tried once more, on the next free profile
- `GET /v1/limits` `logins` entries also carry `profile`
- image jobs and the usage page open in the profile gemini is in
- a used up gemini login moves image jobs on too (2026-12-31): the profile is picked before the job, a job refused
  for quota blocks the login in it, and the next request goes to another profile. The job is not sent a second time
  by the bridge, a picture costs quota. With several profiles each has its own usage reading (quota-ID.json)
- an image keeps the login that made it (`login` in its record.json, 2026-12-31). An edit moves to that
  login's profile while it has quota. Otherwise the newest version is attached to a new chat of the current login;
  a region, mask or object needs the old chat and is refused (`image_other_login`). Reading objects moves there
  too, it costs no quota. Images made before this have no login and are tried in the current profile
- whatever hid the chat (another Google account in the same profile, a chat deleted by the person, an image
  without a recorded login): a chat that does not open with its picture is `chat_not_found` before anything is
  sent, and an edit without region, mask or object attaches the stored newest version to a new chat (2026-12-31)
- a named chat goes to the profile its recorded login was last seen in (2026-12-31). While that login is used up
  the request is 429 with its `reset_at` and the site stays where it is. A chat without a recorded login, or of a
  login no profile holds, is tried where the site is

## 4. Errors

| code | status | extra | state |
|---|---|---|---|
| `context_length_exceeded` | 400 | `max_chars` | code exists, learned value new |
| `too_fast` | 429 | `retry_after` | new |
| `rate_limit_exceeded` (quota used up) | 429 | `retry_after`, `reset_at` | exists, `reset_at` new |
| `verification_required` | 403 | none | new |

`verification_required`: nothing is answered or clicked; further requests for the site fail at once until the page
shows its prompt box without the challenge.

A switched model and a cut message are not errors, since a reply arrived: the completion carries, each only
when it happened (decided 2026-12-30), for any request, bound or not,

    "chat_bridge": { "chat": {...}, "model": { "before": "...", "after": "..." },
                     "sent": { "chars": 30000, "read_chars": 24000, "truncated": true } }

plus `x-chat-bridge-warning`, and the watched turn gets the flag `model_switched` or `truncated`. A message is
only taken as cut where the site's user turns can be read and show a shorter start of the prompt. The texts for too fast, verification and a switched model are not known from live sites: they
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

The bridge takes `--clock FILE` (unix seconds, written by the fake server) for the limits, `next_send_at` and the
cooldown of a refusing site. Idle and timeout waits stay real time.

How the fake behaves (decided 2026-12-27):

- the server decides what happens to each prompt (`POST /send` from the page), so limits, clock and log hold across
  tabs. `fake-chats-server.js PORT DIR [CLOCKFILE]`; without control calls the page behaves as before
- `/control` replaces the keys it names. `replies`: the first whose `match` fits, until replaced
- `limits`: 0 is off. Over `max_chars` the text stays in the box with a notice; `cut_at` shortens the turn silently;
  `gap_s` and `window` refuse with a notice, counted on the fake clock
- `user_turn` and `box` are events: one open tab gets each once, with `"chat": ID` only that chat's tab
- `notice` holds until set to null: `captcha` hides the prompt box behind a challenge, `model_switched` adds a
  notice to each reply. All notice texts are invented, not seen on live sites
- `clock` freezes the time until set again; null returns to real time
