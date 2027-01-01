# chat-bridge: design

## Design

### Principles

- **Real browser, real session.** No scraping of private endpoints, no
  credentials handled: the browser already holds the login.
- **Loopback only.** The endpoint types into logged-in sessions, so `serve`
  binds `127.0.0.1` and has no authentication.
- **Never steal focus.** Tabs the bridge opens are background tabs, text is
  entered with `Input.insertText` and submitted with a real Enter key event
  dispatched over CDP; the user's own tabs and keyboard focus are left alone.
- **Own your tabs.** `serve` opens up to `--max` tabs per site and closes
  them again on SIGINT/SIGTERM. A tab is closed earlier only when it is of no
  use any more: its site hit a message limit, so it cannot receive a prompt
  until the limit resets. A chat that was used and can still take a prompt is
  never closed, and neither is a tab waiting for you to log in or accept a
  dialog. The browser's last tab is never closed either (an attached browser
  would end with it): it is set to `about:blank` instead. It never reuses or closes tabs it did not
  create (`send`/`read`/`eval` are the exception: they attach to an
  existing tab of the site).

### Components

| piece | role |
|---|---|
| `CDP` (cdp.js) | one WebSocket to a tab or to the browser, request/response by `id`, `eval()` helper over `Runtime.evaluate` |
| `SITES` / `ACTIVE` | per-site table (host, home URL, input selector, reply selector); `ACTIVE` is `SITES` without entries that carry a `skip` reason |
| `Chat` (chat.js) | one browser tab: its CDP session, the `history` it is known to hold, `busy` flag, a promise chain that serializes asks |
| `Bridge` | the tab pool per site, tab discovery over `/json`, `acquire()`/`release()` |
| modules | `errors.js`, `tool-calls.js`, `history.js`, `chat-name.js`, `chats.js`, `browser.js`, `watch.js`, `attachments.js`; see [doc/HACKING.md](HACKING.md) section 4 |
| `planPrompt()` | decides between "send only the new turn" and "replay the transcript" |
| `toolPreamble()` / `extractCalls()` | tool calling emulation |
| `completions()` | the `/v1/chat/completions` handler |

The DevTools transport (`cdp.js`), the page driving (`chat.js`) and the failures (`errors.js`) are apart from
`chat-bridge.js`, which keeps the sites, the tab pool, routing, HTTP and the CLI. Imports go one way:
`chat-bridge.js` -> `chat.js` -> `errors.js` <- `cdp.js`.

### Request flow

    client ──POST /v1/chat/completions──▶ completions()
        pick site from `model`
        Bridge.acquire(site, messages)   ── tab holding this history,
                                            else an idle tab,
                                            else a new tab (≤ --max),
                                            else wait for a release
        planPrompt()                     ── continue or fresh
        Chat.ask(prompt)                 ── type, Enter, poll the DOM
        ◀── JSON or SSE ──
        Bridge.release()

### Context handling

OpenAI clients send the **whole message history with every request**. The
bridge keeps, per tab, the exact message list the open chat holds
(`chat.history`, including the assistant reply it just produced).

- **Continuation:** if the request minus its last user turn equals a free
  tab's history, line for line, the request goes to that tab and only the new
  user turn is typed. The site's own conversation carries on.
- **New context:** otherwise an idle tab is reset (`newChat()` navigates to
  the site's home page, only if the tab is dirty) and the entire transcript is
  flattened into one prompt (`System: … User: … Assistant:`).
- A new context therefore needs no signal from the client: `/clear`, an edited
  or rewound history, a different conversation, all simply fail to match.
- After an error the tab's history is cleared, so the next request replays
  the transcript instead of trusting a half-sent state.

### Reply detection

The reply text is read by querying the site's `reply` selector and taking the
**last** match. A reply is *new* when the match count grew or its text
differs from before the send. It is *finished* when the text stayed unchanged
for `--idle` seconds. There is no portable "generation done" signal across
sites, hence the idle timer.

### Streaming

`stream: true` yields an SSE chunk each time the reply text grows, but only
for **append-only** growth. A rewrite of earlier text (some sites re-render
markdown) waits until the text is append-only again.

With tools, text streams until what could be the start of a tool call (a
`{`, a fence, a `tool_call` label or tag, `<function`, DeepSeek's `<｜`,
`WRITE_FILE:`, `PATCH_FILE:`); the calls follow as `tool_calls` deltas
once the reply is whole. Such a reply cannot move to another site any more.
When the client goes away (or `max_tokens` / `stop` ended a stream) the tab
is navigated home, which stops the site's generation, and the request is not
counted as a failure.

### Tool calling (emulated)

Web chats have no tool API. For a request with `tools`:

1. On a fresh chat the first prompt is prefixed with `toolPreamble()`: the
   tools are described, a worked example call is shown, and the model is told
   to answer a call with only a fenced `tool_call` JSON block. Later requests
   to the same chat get a short reminder (`TOOL_REMINDER`) appended instead.
   Both say the files are reachable only through these tools: a site with its
   own sandbox, code interpreter or file search (grok) otherwise looks there,
   finds it empty and gives up.
2. Tool results come back as `role: tool` messages and are flattened to
   `[tool result]` lines; earlier assistant tool calls are re-rendered as the
   same fenced blocks, so the model sees a consistent transcript.
3. The reply is scanned by `extractCalls()` for top-level
   `{"name":…, "arguments":…}` objects whose name is a declared tool, however
   the page decorated them. Matches become `tool_calls` and
   `finish_reason: "tool_calls"`.
4. Calls can only be told apart once the reply is complete, so a streamed
   request with tools gets the text before a possible call at once and the
   calls at the end (see [Streaming](DESIGN.md#streaming)).

Measured per site (doc/PROVIDERS.md): deepseek, qwen, gemini, kimi and mistral
follow the protocol and passed a coding task; chatgpt (logged out), duck and
deepai still ignore it, even with the worked example (duck sometimes obeys
with the end-of-prompt reminder).

### Chats the bridge creates

A request that does not extend a tab's history starts a new chat, and every
chat stays in the site's sidebar. **A session keeps its chat**: the open chat
holds the start of the request when its history is the start of the request's
messages, and what follows is new input, a user turn or the tool results of a
tool round (several results arrive together); only that new part is typed into
the page (`heldPrefix()` in `history.js`, `planPrompt()`). Before 2026-12-05
only a request that ended with a user turn continued, so every tool round
of an agent opened a new chat with the whole transcript. A new chat is still
right when the history differs (an edited or dropped reply, another site or
model, a compaction) or an assistant turn is in the new part. Measures: a tool result is not compared
when matching history (a client that clips old results, like ollama-repl,
keeps its chat); a site's `maxPrompt` (duck.ai: 16000 characters) is checked
before sending and answered as `context_length_exceeded` (also listed as
`max_prompt_chars` in `/v1/models`); every chat is recorded in
`~/.cache/chat-bridge/chats.json`, and `chat-bridge.js chats` lists them per
site (`chats forget [site]` drops the records). The bridge does not delete
chats on the sites yet.

### Naming the chats (decided 2026-12-05, built for deepseek, qwen, gemini and kimi)

A chat the bridge creates is renamed in the site's sidebar to a **designator** the bridge can find again, so a person,
the bridge and ollama-repl all point at the same chat without guessing from its first prompt (the sites title a chat
after its first reply, so two chats look alike):

- The title is the plain session name, at most 60 characters: the `x-session-name` of the request, else its
  `x-session-id`. `qjs-lws`. A request with neither gets the designator `cb-<6 hex>`. The name is what a person calls
  the session, and phalanx keeps it unique; `x-session-id` stays the key for routing.
- A title the bridge made follows the session name: a chat named without one, or whose session was renamed, is renamed
  after its next reply. A title a client set (`/v1/conversations`) and the title of an adopted chat are left alone.
- The rename runs once the first reply of a new chat is complete (the site titles the chat after that reply and would
  overwrite an earlier rename). It drives the page like a person: hover the sidebar entry of the chat (the link whose
  `href` holds the chat id of the URL, or the site's `rename.entry`), click its "..." button, click the menu item
  Rename (`Edit chat name` on Kimi), type the title into the field, Enter (or click `rename.confirm`), then read the
  sidebar entry back. Sidebar, menu, field and new title are waited for, since sites show them late. The composer is
  never typed into, and a menu or dialog is closed when a step fails. Qwen's entries have no address, so the open
  chat's entry is the highlighted one, and its field is a `textarea` in a dialog saved by "Confirm". A rename that
  does not stick is tried once more 5 s later in the same request (a site often offers Rename only a moment after
  the first reply, and a chat of one request gets no next one), then after the next reply, three times at most;
  it never fails the request.
- Every chat is recorded in `~/.cache/chat-bridge/chats.json` as `{ site, url, created, id, session, title, renamed }`;
  `chat-bridge.js chats` prints id, title and url, and `GET /v1/chats` returns the records, so a client finds the chat
  of a session by its id or session without parsing a sidebar. Sites without a `rename` entry in their definition are
  only recorded. `--no-rename` turns the rename off.
- After a restart of the bridge the chat of a session is found by its name (next section). Any other recorded chat
  is continued only by naming it (see [Binding a chat](DESIGN.md#binding-a-chat-decided-2026-12-25)), since the
  history is not kept. Chats of the other sites are not renamed.

### Sessions, chats and tabs (decided 2026-12-28)

A request with `x-session-name` and no `x-chat-bridge-chat` (or `new`) belongs to a session. The name alone is the key, per site:
it is the chat's title and id (no `cb-` prefix, no hash). This replaces the history match for such requests.

- **One session, one chat.** The first request starts it, every later one goes into it, also after an abort, a failed
  reply, a diverging history or a restart of the bridge. Only what follows the last assistant message is typed.
  Before typing, the bridge waits for the site to stop generating; it does not compare the reply on the page. A chat
  that no longer exists on the site is replaced by a new one. Why: the history match lost the chat on every abort.
- **`x-chat-bridge-chat: new` starts the session over.** Neither the record nor the sidebar is used: a fresh chat is
  titled with the name and is the session's chat from then on. The old chat keeps its title; the newest record wins.
  A client sends it once, on the first request. `x-chat-bridge-context` says which happened: `continued` or
  `replayed`. Why: a client must be able to decline resuming.
- **The tab of a session is tracked at all times.** Which tab (CDP target) has which chat open, for which session and
  owned by which bridge process is written to `tabs/TARGET.json` beside `chats.json` (one file per tab, so bridges do
  not overwrite each other) on every change: claim, navigation, chat address known, close.
- **The browser is the truth.** Records of tabs that are gone are dropped, the address is read from the tab.
- **Choosing a tab:** the session's recorded tab, else a tab already showing its chat, else a free one, else a new
  one. A tab owned by another live bridge is never taken; the tab of a session is given to nobody else and does not
  count against `--max`. A tab that was navigated elsewhere goes back to the session's chat.
- `chat-bridge.js tabs` and `GET /v1/tabs` show the table.
- A request without `x-session-name` is matched by its history. An abort there keeps a continued chat: the page is
  loaded again (this stops the site), the history before the aborted request still counts as held, and a request that
  continues it waits for that tab. An aborted first turn leaves for a new chat. Why: the next request started another
  chat, or another tab, for the same conversation.
- The same wait holds after a reply, while the tab is still being recorded and renamed (2026-12-31): a follow-up
  turn that arrives then waits for that tab. A tab that is busy answering is not waited for.

- A client that closes its request stops the scrolling back of its chat, in a completion, a history read and a watch;
  nothing of the part read is saved. The tab is put back on the newest turn.

### Binding a chat (decided 2026-12-25)

A client names the chat it wants with the request header `x-chat-bridge-chat: new | ID | URL`. Without the header
nothing below applies. ID is the id in the chat's address or its `cb-xxxxxx` designator. `auto` models, and a URL of
another site, are refused (400 `invalid_chat`).

- `new` starts a chat and types the whole request, once. ID or URL opens that chat: its address, else (ID) the
  sidebar. A named chat is never replaced by a new one and the history is never typed again
- the new turn is every message after the last assistant message of the request; only that is typed
- before typing, the last reply on the page must be that assistant message. A reply found earlier on the page means
  newer turns (`chat_ahead`, they are in `error.turns`, assistant turns only), else `chat_mismatch`. A request with no
  assistant message gets `chat_ahead` at once, with the turns the page shows (no scrolling back). A turn the bridge
  typed counts as sent only when the page shows it: else `prompt_not_accepted`, and the same turn is typed again
- a turn that was sent but never delivered (timeout, client gone, bridge restarted) is read from the page when the
  same turn is asked again, not typed again. A client that closes a bound request does not stop the site
- the answer names the chat: headers `x-chat-bridge-chat-id` and `-url`; a streamed answer also carries
  `chat_bridge: { chat: { id, url }, warning }` in its last data chunk, since the address may not exist yet when the
  headers go out. A failed rename or record is a warning (`x-chat-bridge-warning`), not an error
- `x-chat-bridge-chat-name` is the chat's name (the session name, else the designator `cb-a3f9d2`), sent once the
  chat is recorded, bound or not
- saved per chat in `chats.json`: address, site model, and the last turn with the reply before and after it
  (plain text)
- a prompt the site refused (`prompt_not_accepted`, `rate_limit_exceeded`, login) is reported with `prompt_sent:
  false` and typed again when asked again
- deepseek keeps only the messages near the scroll position on the page: they are placed by the site's own key, and
  the bridge scrolls back before it decides that a reply is not there
- a chat the bridge did not create (bound by id or address without a record) is never renamed

**Text a person left in the prompt box** (decided 2027-01-01, draft.js; before that it was refused) is set aside for
a send (completions, images), and put back as soon as the prompt has left the box, also when the send fails:

- `x-chat-bridge-input-wait: SEC` first waits that long for the box to empty by itself
- it is kept in `~/.cache/chat-bridge/drafts/` (mode 0600) until it is back in the box
- if the box holds something else by then (the person typed again), nothing is overwritten: the file stays and the
  log names it (`send draft_kept file=...`)
- line breaks are kept, rich formatting is not
- `input_busy` remains when the text changes while it is looked at (someone is typing), when upload cards are in the
  box (they would go with the prompt), when the box cannot be emptied, and for anything that does not send (a
  chat command or history read that would load another page)
- if the send loads another chat first, the text comes back into that chat's box
- a tab with such text is still not picked for another chat while another tab can be had, and stays open when the
  bridge exits

### Cached chats and conversations (decided 2026-12-25)

`GET /v1/chats[?model=]` lists the recorded chats: `{ object: "list", data: [{ id, conversation, model, site, title,
url, created, session, renamed, why? }] }`. `id`, `url` and `conversation` are all accepted by
`x-chat-bridge-chat`. Records saved without ids get ids derived from the address.

The same records in the shape of OpenAI's Conversations API (`id`, `object`, `created_at`, `metadata` of strings):

| request | does |
|---|---|
| `POST /v1/conversations` | a record without a chat; its first request starts one. `items` are refused: they would have to be typed into a site |
| `GET /v1/conversations/{id}` | metadata `model`, `title`, `url`, `session` and the client's own keys |
| `POST /v1/conversations` with `metadata.url` | takes on the chat at that address |
| `POST /v1/conversations/{id}` | stores metadata; a new `title` renames the chat on the site, `pinned: "true"/"false"` pins it. A failure there is `x-chat-bridge-warning` |
| `DELETE /v1/conversations/{id}` | drops the record and its journal only; the chat stays on the site |
| `GET /v1/conversations/{id}/items` | `limit`, `order` (desc), `after`, `scroll`: the turns of the chat's cache, brought up to date first |
| `GET /v1/conversations/{id}/watch` | `after`, `wait`: the turns since a cursor, also those a person typed, see below |

**Chats made by hand** (decided 2026-12-25). `{id}` is a `conv_` id, a `cb-` designator or the site's own chat id (the
one in its address); a chat the bridge has no record of needs `?model=SITE` with it. Such a chat is opened, recorded
as adopted and never renamed. To continue it, send the items back as `messages` with the new turn and name the chat in
`x-chat-bridge-chat`; the last reply is checked as for any bound chat.

Items are answered from the chat's one cache, the watch journal. The page is read when `after` is not given (no
message is sent) and scrolled back only until it meets the cache; `?scroll=1` reloads the whole chat. The answer has
`reaches_start` and `gaps`, and `?order=asc` starts at the oldest turn known. If the browser is away the cache is
served with a warning. The first read of a long chat, and a reload, take a while (up to 4 minutes); what could not be
read is announced in `x-chat-bridge-warning`. Sites without a user selector give assistant turns only. Tool
instructions the bridge added to a prompt are left out. Rules in [doc/PLANNER.md](PLANNER.md) "One cache per chat".

**Watching a chat.** `GET /v1/conversations/{id}/watch?after=c_N&wait=SEC` (long poll, up to 300, default 60) answers
`{ object: "list", data: [turn], cursor, has_more, input_held, generating }`. A turn is `{ id, seq, role, origin,
content, chars, completed_at, replaces, flags }`; `origin` is `bridge` for what the bridge typed, else `user`. Start
without `after` for the cursor of now, `after=c_0` for every turn the bridge saw; an unknown cursor is 410
`cursor_expired` with the current one in `error.cursor`. Ids are given once and survive a restart. The last turn of a
chat comes after it stayed unchanged for `x-chat-bridge-idle` seconds (5), an edited or regenerated one again with
`replaces`. A completion of a named chat reports its two turns as `chat_bridge.turns: { user, assistant }`. The
journal is in `~/.cache/chat-bridge/watch/`, plain text. Tried against the fake site only; rules in
[doc/PLANNER.md](PLANNER.md) section 1.

### What works per site (live, 2026-12-25, rename and delete 2026-12-30)

| site | bind, continue, `chat_ahead` | user turns | rename | delete | pin |
|---|---|---|---|---|---|
| deepseek | tested | tested | tested (2026-12-28) | not verified | menu item seen, not run |
| gemini | tested | tested | tested | not verified | menu item seen, not run |
| chatgpt | tested | tested | no menu button found | refused | no |
| mistral | tested | tested | tested (2026-12-30) | tested (2026-12-30) | no |
| qwen | tested | none | tested (2026-12-28) | refused | tested (2026-12-28) |
| kimi | tested | tested | tested (2026-12-30) | flaky (BUGS) | not tested |
| deepai | tested | tested | tested (2026-12-30) | tested (2026-12-30) | no |
| duck | not tested | none | not tested | not tested | not tested |

History read from a hand-made or recorded chat (live, 2026-12-25): both sides on deepseek, gemini, chatgpt, kimi,
mistral, qwen and deepai. Long chats: deepseek read whole (54 turns, about 200 s); chatgpt keeps only a window on the
page and is joined while scrolling, checked on one chat of 8 turns; gemini and kimi kept everything in the chats
looked at; mistral and qwen long chats are unchecked. duck is untested.

With `--attach` and two browsers on one port (one on `127.0.0.1`, one on `::1`) use `--host '[::1]'` for the second.

### Errors (decided 2026-12-25)

Every failure has `error.code`, `error.phase` (`browser|login|find|verify|send|reply`), `error.prompt_sent` (true: the
prompt reached the site, do not type it again, ask the same turn on the same chat to read the reply),
`error.retry_after` (seconds, when known) and `error.chat` (`{ id, url }` or null). In a stream that already began it
is an `error` data event.

| code | status | meaning |
|---|---|---|
| `browser_unreachable` | 503 | nothing answers on the CDP port, or the connection dropped |
| `login_required` | 401 | the site wants a login |
| `page_changed` | 502 | prompt box not found, or an opened chat shows no reply |
| `chat_not_found` | 404 | not at its address nor in the sidebar |
| `chat_mismatch` | 409 | the chat's replies do not contain the client's last one |
| `chat_ahead` | 409 | the chat has newer turns (`error.turns`) |
| `invalid_chat` | 400 | unusable header value |
| `no_browser` | 503 | the bridge's own browser cannot be used or started, the message says why |
| `browser_conflict`, `invalid_request` | 409, 400 | POST /v1/browser (USAGE.md, "Starting it ahead") |
| `input_busy` | 409 | the prompt box holds a person's text that cannot be set aside (see below); nothing is typed, `retry_after` 5 |
| `context_length_exceeded` | 400 | prompt too long for the site (`max_chars`) |
| `rate_limit_exceeded` | 429 | quota (`reset_at` where the site says when) |
| `too_fast` | 429 | the site, or the gap learned from it, wants a later send (`retry_after`) |
| `verification_required` | 403 | the page asks to verify a human; nothing is clicked |
| `account_suspended` | 403 | no prompt box and the page says the account is suspended or banned (2026-12-31); looked at only then, so a chat that talks about it is not taken for it |
| `confirm_mismatch`, `delete_refused`, `delete_unsupported`, `delete_failed` | 400, 409, 501, 502 | deleting a chat on the site (PLANNER.md) |
| `reply_timeout` | 504 | no reply in time |
| `reply_truncated` | 502 | bound requests only: still growing at the timeout |
| `prompt_not_accepted`, `paid_site_blocked`, `payment_page_reached` | 502, 402, 402 | as before |
| `bridge_error` | 502 | anything else |

### Managing chats: `chats.js` (decided 2026-12-05)

A JS API over CDP to list, create, select, rename and delete the chats of a site, the same calls for every site that
has the function. It takes a CDP session (`{ send(method, params), eval(expression) }`, as the `CDP` class of
`chat-bridge.js` or a `Chat`'s `.cdp`) and the site definition:

    import { Chats } from './chats.js';
    const chats = new Chats(cdp, SITES.qwen);
    await chats.create();                    // fresh chat page, no id yet
    /* ...send the first prompt, wait for the reply... */
    const { id } = await chats.designate('qjs-lws');   // names it "cb-a3f9d2 qjs-lws" in the sidebar
    await chats.select('cb-a3f9d2');         // later: back to that chat
    await chats.delete('cb-a3f9d2');

- A chat is addressed by `ref`: its designator (`cb-xxxxxx`, found in the sidebar titles), the site's chat id, or a
  chat URL. A designator that matches two sidebar entries is an error (`ambiguous`), never a guess.
- `list()` reads the rendered sidebar: `[{ id, designator, title, href, active }]` (what the sidebar has loaded; a long
  history that is not scrolled in is not listed). Qwen's entries have no address in the DOM (`href` is null): the id
  is read from the React data of the row, and `select` clicks the entry. `current()` is the open chat or null.
- `create()` navigates to the site's start page. The site gives the chat its id only after the first prompt, so the
  designator is set afterwards with `designate(session)`, which makes a new designator, renames the open chat to it
  and returns `{ id, title }`.
- `select(ref)` navigates to the chat and checks that the URL carries the chat id.
- `rename(ref, title)` and `delete(ref)` drive the page like a person: hover the entry, click its "..." button, click
  the menu item (Rename / Delete, also in German), type or confirm, then read the sidebar back. Every method answers
  `{ ok, why? }` and never throws for a page that behaves differently. `rename`, `pin` and `delete` wait up to 8 s
  for the sidebar, which a site may load after the page.
- **Delete is guarded**: only a chat whose title holds a designator (one the bridge made) is deleted, unless
  `{ force: true }` is passed, so a person's own chats are never removed by accident.
- Per-site details are the `chats` entry of a site: `{ path (RegExp source of the chat URL path), entry (CSS of the
  sidebar entries, default `a[href]`), more, field, save (the text field and save button of a rename dialog),
  item: { rename, delete, confirm } }`; built-in defaults cover deepseek, qwen, kimi, gemini, chatgpt and mistral. Only
  the fake site is tested end to end (`test/chats-run.sh`); on the live sites only `list()` and `current()` were checked
  (read-only, 2026-12-05: deepseek, qwen, kimi, gemini), plus pin and unpin on qwen (2026-12-28); the other menus
  and the delete confirmation are unverified (see TODO.md).

### Refusals

While waiting for a reply the bridge also watches the page. It reports, as
OpenAI-style errors with a `Retry-After` header where a time is known:

| situation | status / `error.code` | how it is detected |
|---|---|---|
| quota or rate limit used up | 429 `rate_limit_exceeded` | new page text (not there before the send, not part of the prompt) matches `LIMIT_RE`; reset time parsed from "in 3 Stunden" style text, else 15 min |
| login wanted | 401 `login_required` | the tab moved to a login/auth path |
| prompt never taken | 502 `prompt_not_accepted` | the input did not empty after four Enter presses |

The unsent prompt is cleared from the input box. A site that refused is put
on **cooldown** for the `Retry-After` time: later requests for it fail at
once, without touching the browser. For `stream: true` the status is
returned before any chunk, so a client sees a real HTTP error.
ollama-repl uses this to fail over to another model.

### Two logins of one site

A login replaced in the browser (signing out and in, as on qwen) is PLANNER.md, "Logins"; this is about two
logins open side by side.

Gemini is often open twice, once per Google login (`/app/...` and `/u/1/app/...`), each tab titled after the session.
A limit is one login's, not the site's:

- the account of a tab is the `N` of `/u/N/`, 0 without one; home and sidebar addresses keep it.
- the limit banner (`limitBox` in the site table) is read before typing: it was there before the send, so
  `LIMIT_RE` on new text cannot see it.
- a session whose tab is limited moves to an open tab of another account, the one titled after the session first.
  That account's chat of the same title is continued (only the new messages are typed), else a new one is started.
- the site goes on cooldown only when no other account is left. A request refused at the send is tried once more
  on the other account.
- tabs are never opened for another account: only the person's open ones are used.

### No scroll-back before typing

The journal of a chat is brought up to date before a send only when the turns on the page fit it. Scrolling back
to find the fit can take minutes (Gemini reads off-screen turns as empty), and the person sees the chat jump
around instead of the prompt being typed. `watch` and the history endpoint still scroll.

### Billing guard

Nothing the bridge does can buy anything: it types into the prompt box and
presses Enter. Still, three guards keep it that way.

- **`billing` class per site.** `free` (the default) is a consumer chat that
  costs money only if a human clicks Upgrade. `metered` is pay-as-you-go
  credits or an API-style account (openrouter; aistudio and groq, if they
  were adopted). A metered site is **refused unless the bridge runs with
  `--allow-paid`**: requests get HTTP 402 `paid_site_blocked`, and `/v1/models`
  lists it with `available: false, unavailable: "billing_guard"`, so
  ollama-repl's rotation and failover skip it on their own.
- **Enter only in the prompt box.** Before each Enter the bridge focuses the
  prompt box and checks that it holds the focus; otherwise Enter could
  activate a stray button (an Upgrade dialog). No focus, no Enter
  (`prompt_not_accepted`).
- **Payment pages.** If a send makes the tab move to a checkout, billing,
  pricing, subscribe, upgrade, payment, purchase or plans path, the request
  fails with 402 `payment_page_reached` and the site cools down for 5 minutes.

## One running bridge (decided 2026-12-28)

`serve` asks its `--listen` port (not 0) for a running bridge before it starts: `GET /v1/version` answers
`{ source, build, pid, browser }`. `build` is the newest modification time of the bridge's own `.js` files, read at
start (an install sets it to the install time).

- The running one is older: it is asked to restart in place (`POST /v1/restart`) and the new command
  exits 0. It keeps its PID, options and parent, and reads its own path again. Why: whoever started it keeps it.
- Same or newer: the new command says so and exits 0.
- A bridge without `/v1/version` is only reported (exit 1).

`send`, `read` and `eval` go to a running bridge (`POST /v1/command`) instead of CDP, so one process drives the
tabs. The port is `--listen`, else that of the last `serve` (`~/.cache/chat-bridge/serve.json`), else 8089. A
`--port`, `--host` or `--profile` that is not the running bridge's browser keeps the command on CDP. `--idle` and
`--timeout` are passed on. With `--verbose` the command says on stderr which way it goes: the running bridge (port,
pid), or CDP and why.

`/v1/restart` and `/v1/command` need the header `x-chat-bridge-cli` and refuse an `Origin`: `eval` runs script in
logged-in sessions, and a web page must not reach it.

## Restart and status (decided 2026-12-28)

`chat-bridge restart` (`POST /v1/restart`) makes `serve` start again, so that a newly installed version runs without
the parent noticing: the process image is replaced (execve), so the PID, the stdin/stdout pipes and the HTTP port
stay (`--listen 0` is rewritten to the port in use). The script is read again from the same path. The answer comes
first: `{ source, ok, pid, build }`, with the build that is being replaced.

`chat-bridge status` (`GET /v1/status`) answers `{ source, pid, port, build, started, restarting, pending, ready,
browser }`.

SIGUSR1 has no handler and is ignored. Why (user): restart is a command like `send` and `read`; ignoring keeps a
stray signal from ending the process.

- Replies in flight are finished first. A new `/v1/chat/completions` meanwhile gets 503 `restarting` with
  Retry-After 2.
- Session tabs stay open and are picked up from the tab registry (same PID). A tab taken over is recorded as such,
  so it is still never closed. Other tabs of the bridge are closed as on shutdown.
- Lost with the old process: the x-session-id stickiness of auto routing and the watch cursors.
- The startup line is printed again. Linux only (`/proc/self`).

## Verbose logging in serve mode (decided 2026-12-28; the events of LOGGING.md and CDP traffic are built)

`serve` logs what happens inside the bridge very extensively: routing, tabs, chats, typing, reply polling, CDP
traffic, state files and every caught error.

The HTTP traffic of the OpenAI connection to the client (phalanx) is logged too, category `http` (decided
2026-12-28): every request, reply and stream chunk. The log then holds the conversations: it stays mode 600.

The log is read directly with `tail` and `less`, so the file itself is readable (decided 2026-12-28): an event line,
then its payload indented, unescaped and never cut (2026-12-31). CDP traffic is only logged with `--verbose`, so only
such a log can replay a run.

Only `serve` writes `~/.cache/chat-bridge/bridge.log`; every other command logs to stderr unless `--log FILE` is
given (decided 2026-12-28).

Switch, destination and line format: LOGGING.md.

## Tracking by session and model (decided 2026-12-28)

The tracking engine of the bridge maps tabs and chats to the pair (session, site): it alone knows and decides which
tab and which chat a pair has. "Model" here is the site: the session `phalanx` asking for `deepseek` and for `qwen`
gives the two entities `phalanx/deepseek` and `phalanx/qwen`. There is never a second one of a pair, since a site
holds one chat titled `phalanx`. A first request of a pair:

1. takes over an unused open tab of the site (no other session, no other live bridge, nothing typed into it, no reply
   being written), else opens one;
2. opens the chat titled with the session name, from the record or else from the site's sidebar (exact title, the
   newest if a person made several);
3. else starts a new chat and renames it after the first reply.

A tab taken over is the person's: the bridge never closes or blanks it. Limit: only the entries the sidebar has
rendered are searched. With `auto` and a failover the pair is that of the site asked (not discussed, as before).

## Naming the chat of send, read and eval (decided 2026-12-28)

`send`, `read` and `eval` act on one chat, so the command line has to name it: exactly one of `--id NAME` or
`--url URL`. "The first open tab of a site" is not used any more, because with several sessions it typed into
whatever chat happened to be first.

- `--url URL`: the site is the URL's host; a host no site has, or another `--site`, is an error.
- `--id NAME`: a recorded chat by its `cb-xxxxxx`, `conv_` id, chat id, title, label or session, exact match,
  narrowed by `--site`. Several matches are an error that lists their URLs. A name with no record needs `--site`:
  it is opened at its chat address if it is an id, else picked from the sidebar by its title.
- `read N` (user, 2026-12-28) prints the last N messages of the chat, prompts and replies, oldest first, each
  starting with `user:` or `assistant:`, scrolling back for those the page does not show. `read` and `read 1` print
  the latest reply alone, without a label. A site without a `user` selector has replies only.
- `read A-B` (user, 2026-12-28) prints the messages from A to B, counted back from the newest, which is 1: `3-4`
  is the prompt and reply before the latest pair, the same as `4-3`; `2-2` is the second newest alone. Counted from
  the end because a page shows the newest first, counting from the start would scroll the whole chat. A range is
  one argument, a second one is an error: `3 4` could mean two things.
- `-j`, `--ndjson` (user, 2026-12-28): `read` prints one `{"role", "content"}` object per line, the plain `read`
  too (role `assistant`). Messages hold line breaks, so scripts cannot split the plain output.
- A bridge older than the command does not take `read` with an argument or `-j`: the command reads by CDP itself.
- A chat has one tab (user, 2026-12-28). A request naming a chat by URL takes the tab already showing it, also one
  a command or an earlier bridge left, and never closes it; its chat stays locked until that tab is free.
- An open tab already showing the chat is used as it is. Otherwise a tab is opened for it and left open.

### Lost, foreign and off-screen turns (2026-12-29)

- A reply counts only if the newest user message is the prompt, or still the one from before the send. Another
  text there is a person's message: the request fails with `prompt_not_accepted` and never gets their reply. Only
  the start of the texts is compared, as a site renders markdown away.
- A site that keeps every turn element and only empties the off-screen ones (`keeps`, gemini) is read by element:
  the text once seen stays with its element. A turn never seen with text is left out and the history is marked
  incomplete. Joining windows by their text duplicated the chat there.
- "Too many people" (kimi) is a `rate_limit` of 60 s, not 900: the site is crowded, the account is not used up.

## Latency (decided 2027-01-01)

A prompt is submitted, and reply text is sent on, as soon as possible. No fixed wait sits on either
path where the page can be watched or asked instead.

- Enter follows the typing after 50 ms, for the page's own input handlers.
- The reply is read when the page changes (a MutationObserver), at most every 60 ms. A read every 400 ms
  remains as the fallback. The page runs no timer for this: a hidden tab throttles them.
- A follow-up is typed at once when the chat ends in the reply the client got and the site is not
  generating. Only otherwise does the bridge first wait for the turns to settle.
- The end of a reply is still `idle` seconds without a change (default 2.5). Shortening it needs a
  reliable end mark per site (open).
