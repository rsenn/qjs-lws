# chat-bridge

`chat-bridge.js` drives a chatbot **web page in a real browser** over the
Chrome DevTools Protocol (CDP) and exposes it either on the command line or
as an **OpenAI-compatible HTTP endpoint**. Any OpenAI client, ollama-repl
included, can then use the free web tiers of DeepSeek, Qwen, Gemini, Kimi,
ChatGPT, Duck.ai, DeepAI, OpenRouter and Mistral as if they were an API.

It exists because those sites have no (free) API, only a chat page that is
logged in once in a browser. The bridge types into that page and reads the
answer back out of the DOM.

- [Usage](#usage)
- [Design](#design)
- [Specification](#specification)
- [Sites](#sites)
- [Install](#install)
- [Limits](#limits)
- [Backlog](#backlog)

Documents next to this one:

| file | holds |
|---|---|
| [doc/HACKING.md](doc/HACKING.md) | a primer for working on the code by hand, with a map of the source |
| [doc/PROVIDERS.md](doc/PROVIDERS.md) | what each site can do, quirks, billing |
| [doc/HARNESS.md](doc/HARNESS.md) | how ollama-repl reads the bridge like a gateway |
| [doc/PLANNER.md](doc/PLANNER.md) | the contract of the phalanx web planner |
| [doc/DEEPSEEK-TOOLCALL.md](doc/DEEPSEEK-TOOLCALL.md) | DeepSeek's tool-call markup |
| [TODO.md](TODO.md), [BUGS](BUGS), [ChangeLog](ChangeLog) | open work, known bugs, history |

## Usage

    qjsm chat-bridge.js [options] serve            OpenAI-style server
    qjsm chat-bridge.js [options] send "prompt"    type, submit, print
    qjsm chat-bridge.js [options] read             print latest reply
    qjsm chat-bridge.js [options] eval "expr"      raw Runtime.evaluate
    qjsm chat-bridge.js list                       list page tabs
    qjsm chat-bridge.js chats [forget [site]]      list (or drop the records of) the bridge's chats
    qjsm chat-bridge.js check [site...]            selector self-test of the running bridge

| option | default | meaning |
|---|---|---|
| `--site NAME` | first open | site for `send`/`read`/`eval` |
| `--profile DIR` | `~/.chat-bridge-profile` | the bridge's own browser, see [The browser](#the-browser); also `CHAT_BRIDGE_PROFILE` |
| `--port N` | 9222 | CDP port of that browser if it has to be started (else the next free one) |
| `--attach` | off | use the browser on `--host`:`--port` as it is |
| `--host H` | 127.0.0.1 | browser CDP host |
| `--listen N` | 8089 | `serve`: HTTP port, 0 = any free port (the startup line prints the real one) |
| `--max N` | 3 | `serve`: chat tabs per site |
| `--allow-paid` | off | `serve`: also use pay-as-you-go sites (`billing: 'metered'`, now openrouter); also `CHAT_BRIDGE_ALLOW_PAID=1` |
| `--new-tabs` | off | always create tabs with `Target.createTarget`; by default blank tabs that are already open are navigated first (see below) |
| `--no-rename` | off | do not rename the chats the bridge creates, see [Naming the chats](#naming-the-chats-decided-2026-12-05-built-for-deepseek-qwen-gemini-and-kimi) |
| `--max-replay N` | 60000 | `serve`: longest transcript (characters) replayed on another site |
| `--idle SEC` | 2.5 | reply unchanged this long = finished |
| `--timeout SEC` | 180 | give up waiting for a reply |
| `--clock FILE` | off | tests only: the time (unix seconds) for cooldowns and limits |

Tabs: CDP cannot place a created tab in a given window, and some browsers
open a new *window* for a `Target.createTarget`. So `serve` first navigates a
blank tab (`about:blank` or the new-tab page) that is already open, and only
when there is none creates a background tab. A borrowed tab is navigated back
to blank when the chat is retired or the bridge exits (created tabs are
closed). Keep a few blank tabs open to avoid created tabs altogether. Tabs
that already show a site (your own chats) are never taken. `--new-tabs`
always creates.

### The browser

(2026-12-26, asked for by the user) The bridge only ever uses its own browser: a Chrome with a profile directory of
its own, never the person's browser, whatever answers on a CDP port. Log in to the sites in it once.

- the profile's lock names the process; if it runs, the bridge uses it on whatever port it was started with, after
  asking it over CDP that it is that process
- else the bridge starts it at the first use, on `--port` or the next free one (free on `127.0.0.1` and `::1`), and
  leaves it running when it exits
- if that is not possible: 503 `no_browser` (no executable, a profile open without a debugging port, no free port)
- `/v1/health` and `/v1/providers` show it as `browser: { host, port, pid, version, profile, launched, running }`,
  `null` before the first use
- `CHAT_BRIDGE_BROWSER` names the executable (default: google-chrome or chromium in `PATH`),
  `CHAT_BRIDGE_BROWSER_ARGS` adds arguments
- `--attach` takes the browser on `--host`:`--port` as it is, as does a `--host` on another machine; then the body
  of `browser` is `{ host, port, attached: true }`

From ollama-repl, which can start the bridge itself:

    qjsm ../ollama-repl/repl.js --provider bridge

That runs `serve` on a free port, picks one of the available models in turn
(or use `--model NAME`), fails over to another when one hits its limit (after
compacting the conversation, see below), and stops the bridge on exit. `--cdp-port` is the first port to try for the bridge's browser. Or run
the bridge yourself:

    qjsm chat-bridge.js serve
    OPENAI_API_URL=http://127.0.0.1:8089/v1 OPENAI_API_KEY=x \
      qjsm ../ollama-repl/repl.js --provider openai --model deepseek

The **model name selects the site**: a site name (`deepseek`, `qwen`, ...),
`site/model`, or `auto` (see [Routing](#routing-auto-and-autoaxis)). Any other
name is a 404 `model_not_found`.

A site can name a default model (`pick.default`, decided 2026-12-28): the plain
site name then picks it in the page for every new chat, and the request fails if
the menu does not list it, so that a weaker model never answers unnoticed. Qwen
uses `Qwen3.8-Max` (the page itself starts with Qwen3.7-Plus); another one is
`qwen/NAME`.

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
| `CDP` | one WebSocket to a tab or to the browser, request/response by `id`, `eval()` helper over `Runtime.evaluate` |
| `SITES` / `ACTIVE` | per-site table (host, home URL, input selector, reply selector); `ACTIVE` is `SITES` without entries that carry a `skip` reason |
| `Chat` | one browser tab: its CDP session, the `history` it is known to hold, `busy` flag, a promise chain that serializes asks |
| `Bridge` | the tab pool per site, tab discovery over `/json`, `acquire()`/`release()` |
| modules | `tool-calls.js`, `history.js`, `chat-name.js`, `chats.js`, `browser.js`, `watch.js`, `attachments.js`; see [doc/HACKING.md](doc/HACKING.md) section 4 |
| `planPrompt()` | decides between "send only the new turn" and "replay the transcript" |
| `toolPreamble()` / `extractCalls()` | tool calling emulation |
| `completions()` | the `/v1/chat/completions` handler |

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
2. Tool results come back as `role: tool` messages and are flattened to
   `[tool result]` lines; earlier assistant tool calls are re-rendered as the
   same fenced blocks, so the model sees a consistent transcript.
3. The reply is scanned by `extractCalls()` for top-level
   `{"name":…, "arguments":…}` objects whose name is a declared tool, however
   the page decorated them. Matches become `tool_calls` and
   `finish_reason: "tool_calls"`.
4. Calls can only be told apart once the reply is complete, so a streamed
   request with tools gets the text before a possible call at once and the
   calls at the end (see [Streaming](#streaming)).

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

- The title is `cb-<6 hex> <session name>`: the designator first (a narrow sidebar cuts the end), then the
  `x-session-name` of the request, else its `x-session-id`, at most 24 characters. `cb-a3f9d2 qjs-lws`. The name is what
  a person calls the session; `x-session-id` stays the key for routing and records, and need not be readable.
- A title the bridge made follows the session name: a chat named without one, or whose session was renamed, is renamed
  after its next reply. A title a client set (`/v1/conversations`) and the title of an adopted chat are left alone.
- The rename runs once the first reply of a new chat is complete (the site titles the chat after that reply and would
  overwrite an earlier rename). It drives the page like a person: hover the sidebar entry of the chat (the link whose
  `href` holds the chat id of the URL, or the site's `rename.entry`), click its "..." button, click the menu item
  Rename (`Edit chat name` on Kimi), type the title into the field, Enter (or click `rename.confirm`), then read the
  sidebar entry back. Sidebar, menu, field and new title are waited for, since sites show them late. The composer is
  never typed into, and a menu or dialog is closed when a step fails. Qwen's entries have no address, so the open
  chat's entry is the highlighted one, and its field is a `textarea` in a dialog saved by "Confirm". A rename that
  does not stick is tried again after the next reply, three times at most; it never fails the request.
- Every chat is recorded in `~/.cache/chat-bridge/chats.json` as `{ site, url, created, id, session, title, renamed }`;
  `chat-bridge.js chats` prints id, title and url, and `GET /v1/chats` returns the records, so a client finds the chat
  of a session by its id or session without parsing a sidebar. Sites without a `rename` entry in their definition are
  only recorded. `--no-rename` turns the rename off.
- After a restart of the bridge a recorded chat is continued only by naming it (see [Binding a chat](#binding-a-chat-decided-2026-12-25));
  without the header the next request starts a new chat, since the history is not kept. Chats of the other sites are
  not renamed.

### Binding a chat (decided 2026-12-25)

A client names the chat it wants with the request header `x-chat-bridge-chat: new | ID | URL`. Without the header
nothing below applies. ID is the id in the chat's address or its `cb-xxxxxx` designator. `auto` models, and a URL of
another site, are refused (400 `invalid_chat`).

- `new` starts a chat and types the whole request, once. ID or URL opens that chat: its address, else (ID) the
  sidebar. A named chat is never replaced by a new one and the history is never typed again
- the new turn is every message after the last assistant message of the request; only that is typed
- before typing, the last reply on the page must be that assistant message. A reply found earlier on the page means
  newer turns (`chat_ahead`, they are in `error.turns`, assistant turns only), else `chat_mismatch`
- a turn that was sent but never delivered (timeout, client gone, bridge restarted) is read from the page when the
  same turn is asked again, not typed again. A client that closes a bound request does not stop the site
- the answer names the chat: headers `x-chat-bridge-chat-id` and `-url`; a streamed answer also carries
  `chat_bridge: { chat: { id, url }, warning }` in its last data chunk, since the address may not exist yet when the
  headers go out. A failed rename or record is a warning (`x-chat-bridge-warning`), not an error
- `x-chat-bridge-chat-name` is the chat's designator (`cb-a3f9d2`), sent once the chat is recorded, bound or not
- saved per chat in `chats.json`: address, site model, and the last turn with the reply before and after it
  (plain text)
- a prompt the site refused (`prompt_not_accepted`, `rate_limit_exceeded`, login) is reported with `prompt_sent:
  false` and typed again when asked again
- deepseek keeps only the messages near the scroll position on the page: they are placed by the site's own key, and
  the bridge scrolls back before it decides that a reply is not there
- a chat the bridge did not create (bound by id or address without a record) is never renamed

**Text a person left in the prompt box** (2026-12-26) is never typed over, sent along or navigated away from: the
request fails with `input_busy`, header `x-chat-bridge-input-wait: SEC` waits that long for the box to empty first.
A tab with such text is not taken for another chat, and stays open when the bridge exits.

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
| `DELETE /v1/conversations/{id}` | drops the record and its cached turns only; the chat stays on the site |
| `GET /v1/conversations/{id}/items` | `limit`, `order` (desc), `after`: the chat's history as its page shows it |
| `GET /v1/conversations/{id}/watch` | `after`, `wait`: the turns since a cursor, also those a person typed, see below |

**Chats made by hand** (decided 2026-12-25). `{id}` is a `conv_` id, a `cb-` designator or the site's own chat id (the
one in its address); a chat the bridge has no record of needs `?model=SITE` with it. Such a chat is opened, recorded
as adopted and never renamed. To continue it, send the items back as `messages` with the new turn and name the chat in
`x-chat-bridge-chat`; the last reply is checked as for any bound chat.

Items are read from the page when `after` is not given (no message is sent), and paged from that copy after. If the
browser is away the copy is served with a warning. A long chat is scrolled through, which takes a while (up to 4
minutes); what could not be read is announced in `x-chat-bridge-warning`. Sites without a user selector give assistant turns only. Tool
instructions the bridge added to a prompt are left out.

Items are cached in `~/.cache/chat-bridge/items/`, one file per conversation, in plain text.

**Watching a chat.** `GET /v1/conversations/{id}/watch?after=c_N&wait=SEC` (long poll, up to 300, default 60) answers
`{ object: "list", data: [turn], cursor, has_more, input_held, generating }`. A turn is `{ id, seq, role, origin,
content, chars, completed_at, replaces, flags }`; `origin` is `bridge` for what the bridge typed, else `user`. Start
without `after` for the cursor of now, `after=c_0` for every turn the bridge saw; an unknown cursor is 410
`cursor_expired` with the current one in `error.cursor`. Ids are given once and survive a restart. The last turn of a
chat comes after it stayed unchanged for `x-chat-bridge-idle` seconds (5), an edited or regenerated one again with
`replaces`. A completion of a named chat reports its two turns as `chat_bridge.turns: { user, assistant }`. The
journal is in `~/.cache/chat-bridge/watch/`, plain text. Tried against the fake site only; rules in
[doc/PLANNER.md](doc/PLANNER.md) section 1.

### What works per site (live, 2026-12-25)

| site | bind, continue, `chat_ahead` | user turns | rename | pin |
|---|---|---|---|---|
| deepseek | tested | tested | tested (2026-12-28) | menu item seen, not run |
| gemini | tested | tested | tested | menu item seen, not run |
| chatgpt | tested | tested | no menu button found | no |
| mistral | tested | tested | no menu button found | no |
| qwen | tested | none | tested (2026-12-28) | tested (2026-12-28) |
| kimi | tested | tested | worked once, failed once (no text field) | not tested |
| deepai | tested | tested | no | no |
| duck | not tested | none | not tested | not tested |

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
| `input_busy` | 409 | the prompt box holds text the bridge did not type; nothing is typed, `retry_after` 5 |
| `context_length_exceeded` | 400 | prompt too long for the site |
| `rate_limit_exceeded` | 429 | quota |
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

## Specification

### HTTP endpoints

| method, path | behaviour |
|---|---|
| `GET /v1/models` | one entry per active site, `owned_by: "chat-bridge"`, in the shape of a freellmapi entry: `name`, `context_window` and `context_length` (only where the window is known), `execution_status` (`ready`, `exhausted` on cooldown, `needsKey` when the billing guard or a login blocks it), `supported_parameters`, `capabilities` (`tools`, `vision`, `reasoning`, `stream`), plus `available`, `billing`, `max_prompt_chars` and, while unavailable, `unavailable` (kind) and `resets_at` |
| `GET /v1/usage` | the month's ledger as a freellmapi gateway shapes it (`object: "usage"`, `requests`, `tokens` estimated, `byPlatform` per site, `resetsAt`), plus `source: "chat-bridge"` |
| `GET /v1/providers` | health per site: `status` (`healthy`, `rate_limited`, `logged_out`, `billing_guard`), `keys: 1`, `resume_at`, `requests_remaining_pct` (once a budget is learned), `last_error`, `tabs`, `median_ms`, `success_rate`; `counts` per status |
| `GET /v1/quota-forecast` | a pool per site whose budget was learned (limit, used, remaining, `reset_at`, `low_balance`) |
| `GET /v1/health` | `{ status: "ok", source: "chat-bridge", ready: N, browser }`, see [The browser](#the-browser) |
| `GET /v1/chats`, `/v1/conversations...` | the recorded chats, see [Cached chats and conversations](#cached-chats-and-conversations-decided-2026-12-25) |
| `POST /v1/chat/completions` | OpenAI chat completion; `messages`, `model`, `stream`, `tools`, `max_tokens` (four characters a token, `finish_reason: length`) and `stop` (up to the first match) are honoured. `model` is `auto[:axis]`, a site name or `site/model` (split at the first `/`; sites with a `pick` entry only; no substring guessing: an unknown name is a 404 `model_not_found`). Headers `x-chat-bridge-timeout` / `x-chat-bridge-idle` (seconds) override the site's and the bridge's |
| `POST /v1/check` | selector self-test: body `{ "site": "name" or ["a","b"] }`, default every site; one real prompt each (a message of the quota), result `{ site, ok, stage: input\|send\|reply\|done, ms, error }`, kept as `check` in `/v1/providers`. A failed check makes the site `invalid` for an hour (left out of auto routing) until a request works again. CLI: `chat-bridge.js check [site...]` calls the running bridge |

### Tool call formats

Tool calling is emulated (web chats have none): the first prompt of a chat
lists the tools and says how to call them, and the calls are read back out of
the reply text. Two formats, decided 2026-12-10:

- `json` (default): a fenced block holding `{"name":..,"arguments":{..}}`.
- `xml`: `<tool_call><function=NAME><parameter=KEY>VALUE</parameter>..
  </function></tool_call>`, the format Qwen3-Coder models are trained on. Needs
  no JSON escaping, which is where weaker models break on multi-line
  arguments (`write_file`, `run_command`). A value is a string, coerced by the
  tool's schema type (number, boolean, object and array as JSON).

DeepSeek's own markup (`<｜DSML｜invoke name="..">`, see
[doc/DEEPSEEK-TOOLCALL.md](doc/DEEPSEEK-TOOLCALL.md)) is read too, as some replies carry it instead of
what was asked for. It is never asked for, and a bare `<invoke>` without the
`DSML` mark is not a call.

The parser (`extractCalls()`) accepts both whatever was asked, because a model
that ignores the request falls back to its trained format; a missing
`</tool_call>` or `</parameter>` is tolerated, a call to an unknown tool or
without its required arguments is dropped. What is *asked* for follows the
site's `toolFormat` (default `json`; set it in the `CHAT_BRIDGE_SITES` file like any site key), the request header
`x-chat-bridge-tool-format: json|xml` beats it. The preamble, the end-of-prompt
reminder and replayed calls of earlier turns (`line()`) use the asked format;
matching of a request against a chat's history does not depend on it.

### File blocks (decided 2026-12-27)

A file or a patch inside JSON is one long escaped string in the web chat. A site
with `fileBlocks: true` (today `deepseek`) is also told to write them as code
blocks, which the page highlights and offers to copy or download:

````
WRITE_FILE: `src/midi.c`
```c
whole content of a new file
```
END_FILE

PATCH_FILE: `src/midi.c`
```diff
@@
 context
-old line
+new line
```
END_FILE
````

| Block | Becomes |
|---|---|
| `WRITE_FILE:` | `write_file {path, content}` (or `create_file`), content ends with a newline |
| `PATCH_FILE:` | `edit_file {path, old_string, new_string}`; several hunks: `edits` if the schema has it, else a call per hunk |

- offered and read only when the request has such a tool, with its parameter
  names; JSON calls keep working
- the closing fence followed by `END_FILE` ends a block, so inner fences are
  content; without it (a cut off reply) nothing from the header on is run
- `@@` line numbers are ignored; a hunk without old lines, or a patch without
  hunks, gives an empty `old_string`, which `edit_file` refuses, so the model
  hears about it
- the parser reads blocks on every site; only the asking is per site

### Selftest

`selftest.js` (`qjsm selftest.js [--port 8089] [--stages chat,tools,image,audio,file]
[--force] [site...]`) round-trips real prompts through the running bridge, one
site at a time, and prints one line per site and stage. Each stage costs
messages of the site's quota, so it is opt-in per stage and pay-as-you-go
sites are skipped unless the bridge runs with `--allow-paid`.

- **chat**: turn 1 tells a random word, turn 2 (the full conversation, as a
  harness sends it) asks for it. Passes when the reply holds the word *and*
  `/v1/chats` shows at most one new chat for the site: the second turn stayed
  in the same chat instead of replaying into a new one.
- **tools**: one tool request per format (`json`, `xml`, through the header),
  then the tool result round. Passes a format when the reply is a `tool_calls`
  with the right arguments and the final answer holds the tool's value.
  Reports which format worked; the suggested `toolFormat` is the first that
  passed.
- **image**: a generated solid-colour PNG, asked for its colour.
- **audio**: speech of a random word made with `espeak-ng` or `espeak` (the
  stage is skipped without one), asked to repeat the word. Result is split in
  `accepted` (the upload went through, no refusal) and `understood`.
- `--force` sends the header `x-chat-bridge-force: 1`: sites whose
  `capabilities` say no tools or no vision are tried anyway, and the report
  says what the entry should be. Without it they are `skip (capabilities)`.

Exit code 0 when every stage that ran passed. The report ends with a
suggested `capabilities`/`toolFormat` entry per site; nothing is written.

### Attachments (images, audio, files)

Decision (recorded before the code, see attachments.js):

- A message `content` array may carry `image_url` (`url` is a `data:` URL or
  http(s)), `input_audio` (`data` base64, `format`) and `file` (`file_data`
  data URL, `filename`) parts. The text parts still become the prompt as before.
- The parts of the messages that are sent to the page (only the new turn when
  the chat continues, else every message of the flattened transcript) are
  put into the page's file input before the prompt is typed. No temp files and
  no local path: a `File` is built in the page from the base64 data and the
  input gets it through a `DataTransfer` plus `input`/`change` events, so
  it also works with a browser on another host (`--host`).
- Of the inputs the selector finds, each file goes to the first one whose
  `accept` takes it (Gemini has one for photos and others for documents); a
  file none takes is refused (`not_accepted`).
- The input is the site's `attach` selector (default `input[type=file]`).
  `attachOpen` (optional, a selector or a list of them) is clicked first, in
  order, with pointer events: some sites create the input only then, and qwen
  takes a file only after "Upload attachment" was picked in its mode menu
  (without it the input is emptied and nothing uploads).
- A site with `attached: { card, busy, remove }` has its upload checked: one
  new `card` per file and none matching or holding `busy`, within 60 s plus
  10 s per MB (or `seconds`). Else the prompt is not typed, the new cards are removed and the
  request fails with `prompt_not_accepted`, so a reply never answers without
  its file. A page that is still loading drops files without a word (gemini), so
  as long as no card at all has appeared the files are set again every 5 s.
  `busy` also matches a failed upload (kimi). Entries: qwen, gemini, kimi,
  chatgpt, duck, deepai; the rest wait a fixed time.
- Only sites with `capabilities.vision: true` (today `gemini`) take attachments. A request
  with attachments for another site is a 400 `invalid_request_error` (code
  `attachments_not_supported`), never silently dropped. With `model: auto`
  such a request is only routed to a site with `vision`.
- At most 5 attachments and 20 MB of data per request, else 400.
- Open: `attached` for deepseek, mistral and openrouter (no logged in page
  to look at); without it the pause is 1.5 s plus 0.5 s per MB.

### Code blocks of a reply

A code block is read from the markdown token the page's renderer keeps with it
(React props of the `pre`, `{ type: 'code', lang, text }`), where there is one,
else from its text. qwen draws code with an editor, whose text holds the
language label and line numbers and may leave lines out.

Everything else returns 404. Fields that are accepted and ignored:
`temperature`, `top_p`, `response_format`, … (a web
chat offers no such knobs).

`usage` is an estimate: characters / 4 of the prompt really typed into the
site and of the reply, with `estimated: true` (the streamed answer carries it
in a last chunk with an empty `choices`). Every completion answer from a
known site has the headers `x-routed-via: SITE/default`, `x-request-id` (the
`chatcmpl-` id) and `x-response-ms` (time until the answer was complete) and
`x-chat-bridge-context` (`continued`: the open chat held the start of the
conversation and only the new turn was typed; `replayed`: the whole
conversation was typed into a fresh chat).

Errors: bad JSON → 400, no messages → 400, tab/site problems → 502, no reply
before `--timeout` → 504, site refusals as in [Refusals](#refusals).

### Routing: auto and auto:AXIS

`model: "auto"` (and `auto:smart|fast|reliable|cheap|balanced`) lets the
bridge pick the site, like a freellmapi gateway. It takes the ready sites
(not on cooldown, not logged out, not billing-guarded; only tool-capable ones
when the request has `tools`; never one with `"auto": false`) and orders them
by a score of what it measured (reliability: the share of good answers, with a
prior; speed: the median latency) and the static `rank` of the site (the
verdicts of [doc/PROVIDERS.md](doc/PROVIDERS.md), 1 best). The axis sets the weights; `cheap`
prefers the site used least this month, so the free quotas wear evenly.

When the chosen site refuses before any reply text (a limit, a login, a prompt
it does not take, a timeout, a missing tab), the request goes to the next one
and the conversation is replayed there as one transcript, at most `--max-replay`
characters (default 60000; longer is a 400 `context_length_exceeded`, not a
truncated chat). A streamed answer that already began cannot move. The
answer carries `x-routed-via`, `x-fallback-attempts` and `x-fallback-trail`
(`alpha/default key1: rate_limit; ...`). When every site fails the error is
the gateway's: `All models rate-limited after N attempts. Soonest cooldown
reset ~Ns. Attempt trail: ...` (429 `routing_exhausted`, with Retry-After), or
`All models exhausted: no site can serve this request right now` when none
was left to try, so a client that reads those messages (the harness's `/model
skip`) works unchanged. A conversation (`x-session-id`, or
`x-chat-bridge-conversation`) stays on the site that answered it while that
site is ready.

### Counters, learned budgets and the state file

The bridge counts per site and per month: requests, successes, refusals by
kind, prompt and reply characters (tokens are characters / 4, estimated),
the latency of the last 20 answers and the last error. A site's **budget**
is learned, not configured: when it refuses with a limit, the messages sent
since its previous limit are recorded as its budget and the notice's time as
its window. From then on completions carry `x-ratelimit-limit`,
`x-ratelimit-remaining` and `x-ratelimit-reset` (an estimate: the window the
last notice named, else a day) and `/v1/quota-forecast` lists the pool. A
fresh install knows no budget until a site has refused once.

Counters, learned budgets and the running cooldowns are written to
`$CHAT_BRIDGE_STATE` (default `~/.cache/chat-bridge/state.json`) after every
request, so a restart forgets neither the limits nor a cooldown. A new month
resets the counters and keeps the learned budgets. The ollama-repl harness
recognizes a bridge by `source: "chat-bridge"` in `/v1/usage` and reads these
endpoints like a gateway's: `/gateway usage|providers|forecast|limits|limited|models`,
`/model list` (sites with their cooldowns and return times), `/standby` and
delegation discovery (sites with `tools: false` are left out). It has no
dashboard, `/route`, `/proxy` or sticky sessions.

### Site table entry

    name: {
      host,   // hostname of the chat page, used to match open tabs
      home,   // URL that opens a fresh chat
      input,  // selector of the prompt box (first visible match)
      reply,  // selector of the assistant messages (last match is read)
      billing, // 'free' (default) or 'metered', see Billing guard
      rank,   // optional: preference for auto routing, 1 best
      auto,   // optional: false keeps the site out of auto routing
      name,   // optional: display name in /v1/models (default: the key)
      context, // optional: window in tokens, null when unknown (never guessed)
      capabilities, // optional: { tools, vision, reasoning, stream }, default tools and stream true
      skip,   // optional: why the site was looked at and not adopted
      timeout, idle, // optional: seconds, this site's own overall and idle time (default: --timeout, --idle)
      models, // optional: model names listed in /v1/models as site/model
      pick,   // optional: how site/model selects a model: { url: 'https://host/chat?model={model}' }
              // or { open: selector of the model menu button, option: selector of its entries } (clicked by text)
              // and default: the model picked for the plain site name
      ready,  // optional: part of a request's address, waited for before typing
      reset,  // optional: a script run in a fresh chat for a known start state
      sendFailed, // optional: text the page shows when it could not send the prompt
      attach, attachOpen, // optional: file input selector (default input[type=file]), button to click first, see Attachments
    }

`ready` (optional) is part of the address of a request the page makes once it
has started: nothing is typed before that request is done, or 20 s have passed.
qwen draws its input at once but drops a prompt sent from it in the first
moments, without an error.

`sendFailed` (optional) is text the page shows when it could not send a prompt
(deepseek: "Send failed. Try again later."). New on the page with no reply, it
ends the request with `prompt_not_accepted` and `prompt_sent: false` instead of
running into the reply timeout.

`input` is waited for (up to 20 s) before typing; "input field not found,
selector outdated?" means the site changed its markup. An input that has
emptied again is how the bridge knows the page took the prompt: Enter is
repeated up to four times until it does.

### Concurrency

One prompt at a time per tab (a promise chain per `Chat`); parallel requests
use parallel tabs up to `--max` per site, extra requests wait for a release.

## Sites

Status as of 2026-11. "verified" = a prompt/reply round trip through `serve`.

| site | status | notes |
|---|---|---|
| deepseek | verified | plain, streaming, tool calls |
| qwen | verified | plain, streaming, tool calls |
| gemini | verified | plain, streaming, tool calls (a replayed transcript is read as instructions) |
| kimi | verified | plain, streaming, tool calls; EU users: `www.kimi.ai/chat` (not `kimi.com`) |
| chatgpt | verified | logged in (free plan) since 2026-11-05; input `#prompt-textarea, #mobile-composer-prompt, div.ProseMirror`; chat only, ignores tools |
| duck | verified (chat only) | needs the terms dialog accepted once by the user; ignores tools |
| deepai | verified (chat only) | ignores tools; can sit in an image-edit mode |
| openrouter | verified, **metered** | pay-as-you-go: refused unless `--allow-paid`; very slow stream |
| mistral | verified (plain, multi-turn, streaming, tools) | free tier has a message limit; concurrency and a long stream untested because the limit was hit |
| venice | skipped | no reply read in a test (anonymous use is rate-limited and gated) |
| aistudio | skipped | free Gemini API key exists, and gemini is already covered |
| groq | skipped | API playground behind a login, not a chat; groq has an OpenAI-compatible API |

`mistral.ai/products/vibe` was also considered: it is a product page for a
coding CLI, not a chat, so it has no entry.

To add a site: open it logged in, find the prompt box and the element that
holds one assistant reply (`eval` is made for this), add a `SITES` entry,
then check plain, multi-turn, streaming and a tool request through `serve`.
Prefer stable attributes (`data-*`, utility classes) over hashed class names.

## Install

`cmake --install` puts the entry script in `bin/` as `chat-bridge` and its own
files (`tool-calls.js`, `history.js`, `chat-name.js`, `attachments.js`,
`chats.js`, `browser.js`, `watch.js`, `selftest.js`) in
`<prefix>/lib/qjs-lws/chat-bridge/`. At install time (so `--prefix` and
`DESTDIR` are honoured, `cmake/install-example.cmake`) the imports are
rewritten: `../../lib/X` becomes the bare module name `X` from the QuickJS
module dir, `./file.js` of the entry script becomes the absolute path in
`lib/qjs-lws/chat-bridge/`. A new file the bridge imports must be added to the
`install_example(chat-bridge ...)` call in `CMakeLists.txt`.

## Limits

- Needs a running, logged-in browser; sites change their markup without
  notice, so selectors rot.
- Free tiers have their own message limits, captchas, consent dialogs and
  terms pages. The bridge does not click through any of them on purpose.
- Replay of a long transcript into a fresh chat is one big text prompt: it
  costs the site's context and quota.
- Context matching is exact; a client that rewrites old messages
  (compaction, edited system prompt) triggers a replay every time.
- Token counts are only estimates (characters / 4); no sampling parameters.
- Use only with accounts and services whose terms allow automated use.

## Backlog

Open work is tracked in [TODO.md](TODO.md), bugs in [BUGS](BUGS).

## Testing

`test/browser.sh` checks the own-browser rule and `test/bind.sh` chat binding, both headless against the fake site;
`test/chats-run.sh` checks `chats.js`. The unit tests are `qjsm test-X.js` (tool calls, history, chat names,
attachments, watch).
`bind.sh` also scripts that site (replies, limits, captcha, a person's turn, a fake clock read with `--clock FILE`),
see [doc/PLANNER.md](doc/PLANNER.md) section 6.

`test/run.sh` runs the bridge against a fake chat site (`test/fake-site.html`)
in a throwaway headless Chrome with its own profile and CDP port (9333), so
your own browser is not touched. It checks `/v1/models` (also against a saved gateway entry, `test/shape.js`), the estimated `usage` and routing headers, a plain and a
streamed reply, tool calls (nested and flat arguments), the refusals (prompt
not taken: 502, daily limit: 429 with `Retry-After`) and a site whose layout
changed. The site is added with `CHAT_BRIDGE_SITES=file.json`, a JSON object
`{ name: { host, home, input, reply } }` merged over the built-in sites.
Needs google-chrome (or `$CHROME`), qjsm, and `QUICKJS_MODULE_PATH` pointing at
a `lws.so` build. `test/probe.js` is the part that talks to the bridge.
`run.sh` also runs `selftest.js` against a page that behaves like a model (`fakename`). On the live sites, run it by hand against a bridge you started: `qjsm selftest.js [site...]` (see "Selftest"; `toolFormat` is set per site in the `CHAT_BRIDGE_SITES` file).

