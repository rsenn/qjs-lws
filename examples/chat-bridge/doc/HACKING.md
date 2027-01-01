# Hacking on chat-bridge

A primer for working on chat-bridge by hand: what it is, how the pieces fit,
how to poke at each piece from a terminal, and how to change things safely.
Read it top to bottom once, then use the recipes (part 8) and the pitfalls
(part 9) as a reference. Other documents:

| document | what it holds |
|---|---|
| [../README.md](../README.md), [../INDEX.md](../INDEX.md) | overview, which file does what |
| [USAGE.md](USAGE.md), [DESIGN.md](DESIGN.md), [SPEC.md](SPEC.md) | options and browser, design, the HTTP specification |
| [PROVIDERS.md](PROVIDERS.md) | what each site does and where it is quirky |
| [HARNESS.md](HARNESS.md) | how ollama-repl reads the bridge like a gateway |
| [PLANNER.md](PLANNER.md) | the contract of the phalanx web planner: browser, chat watch, limits |
| [DEEPSEEK-TOOLCALL.md](DEEPSEEK-TOOLCALL.md) | DeepSeek's tool-call markup, what leaks, which parsers read it |
| [../TODO.md](../TODO.md) | open work and decisions, newest threads on top |

Everything below refers to functions and files by name, not by line number,
because line numbers drift. `grep -n 'name' chat-bridge.js` finds them.

Contents:

1. [The idea in one page](#1-the-idea-in-one-page)
2. [Set up a workbench](#2-set-up-a-workbench)
3. [Driving a page by hand](#3-driving-a-page-by-hand)
4. [Map of the source](#4-map-of-the-source)
5. [Walkthrough: one request, end to end](#5-walkthrough-one-request-end-to-end)
6. [The parts in depth](#6-the-parts-in-depth)
7. [State on disk, environment, headers](#7-state-on-disk-environment-headers)
8. [Recipes](#8-recipes)
9. [Pitfalls](#9-pitfalls)
10. [Testing](#10-testing)
11. [Project conventions](#11-project-conventions)

---

## 1. The idea in one page

Consumer chatbots (DeepSeek, Qwen, Gemini, Kimi, ChatGPT, Duck.ai, ...) have
a free web chat but no free API. chat-bridge makes the chat page *be* the API:

    OpenAI client ──HTTP──▶ chat-bridge ──CDP/WebSocket──▶ Chrome tab ──▶ chatbot site
    (ollama-repl, curl)     (qjsm program)                 (logged in)

- A browser runs with a dedicated profile that is logged in to the sites and
  has **remote debugging** on. The bridge starts and finds it itself.
- chat-bridge talks to that browser with the **Chrome DevTools Protocol
  (CDP)**: JSON messages over a WebSocket. It can evaluate JavaScript in a
  page (`Runtime.evaluate`), type text (`Input.insertText`), press keys
  (`Input.dispatchKeyEvent`), navigate (`Page.navigate`), open and close tabs
  (`Target.createTarget`, `Target.closeTarget`).
- "Sending a prompt" means: put the text in the page's prompt box, press
  Enter, then poll the page's DOM until the last assistant message stops
  growing. "Reading the reply" is a CSS selector plus `innerText`.
- On top of that sits a thin OpenAI-compatible server:
  `POST /v1/chat/completions` (plain and SSE streaming), `GET /v1/models`,
  and gateway-style status endpoints.

Everything else in its 2600 lines is about making that robust:

- **Which tab** gets which request (a tab pool, history matching, so a
  conversation keeps its chat instead of opening a new one per turn).
- **Tool calling**, which web chats do not have: emulated in the prompt and
  parsed back out of the reply text.
- **Refusals**: a daily limit, a login wall, a payment page, a prompt the page
  would not take. They become real HTTP errors with `Retry-After`.
- **Routing**: `model: "auto"` picks the best ready site and fails over.
- **Bookkeeping**: counters, learned quotas, cooldowns that survive a restart.
- **Attachments**: images, audio and files pushed into the page's file input.
- **Chat hygiene**: bridge-made chats get a designator in the site's sidebar
  and can be listed and deleted again.

Two properties shape every design decision:

1. **The page is the truth, not the bridge.** The site keeps its own
   conversation. The bridge only remembers *what it believes the page holds*
   (`chat.history`) and treats any doubt as "start a new chat".
2. **Never disturb the user.** Background tabs only, no window focus, Enter
   only inside the prompt box, nothing clicked but what is named in a site
   entry, and nothing that could buy something.

---

## 2. Set up a workbench

You need `qjsm` (the QuickJS runtime from qjs-modules) with the `lws.so`
module of this repository on `QUICKJS_MODULE_PATH`, and Chrome.

**Browser.** The bridge only uses its own browser, a Chrome with a profile of
its own (`--profile DIR`), which it starts at the first use and leaves running
([USAGE](USAGE.md), "The browser"). `--attach` takes the browser on
`--host`:`--port` as it is instead, for example one you started by hand:

    google-chrome --remote-debugging-port=9222 \
      --user-data-dir=$HOME/.chat-bridge-profile \
      https://chat.deepseek.com https://chat.qwen.ai

Log in once in the bridge's window (and accept any terms dialogs yourself: the bridge
never clicks them). Leave two or three `about:blank` tabs open: the bridge
prefers to *borrow* a blank tab and navigate it, because some browsers open a
whole new window for a tab created over CDP (`--new-tabs` forces creation).

**Check the browser answers:**

    curl -s http://127.0.0.1:9222/json/version | head
    curl -s http://127.0.0.1:9222/json | head -40     # the tabs, with their WebSocket URLs

**Run the bridge** (from `examples/chat-bridge/`):

    qjsm chat-bridge.js serve                         # port 8089
    qjsm chat-bridge.js --attach --port 9222 serve    # a browser already running
    qjsm chat-bridge.js --listen 0 serve              # any free port, printed at startup
    qjsm chat-bridge.js --idle 4 --timeout 300 serve  # a slow site

Run scripts as `qjsm script.js` (never `qjsm -m script.js`: `-m` is the
module loader, not "run with module support").

**Talk to it:**

    curl -s localhost:8089/v1/models | head -c 600
    curl -s localhost:8089/v1/chat/completions -H 'content-type: application/json' \
      -d '{"model":"deepseek","messages":[{"role":"user","content":"say pong"}]}'

**A site-free workbench.** `test/run.sh` starts its own headless Chrome, a
fake chat site and a bridge, all on private ports, and runs the tests.
`HOLD=1 test/run.sh` stops after the setup and leaves everything running so
you can `curl` the bridge (port 18089 by default) and watch the fake page
without spending a single message of a real quota. This is the safest place to
learn the code. See [part 10](#10-testing).

---

## 3. Driving a page by hand

Before reading any code, do by hand what the bridge does. The CLI commands
(`list`, `eval`, `send`, `read`) expose the primitives. `eval`, `send` and `read`
name their chat with `--url URL` or `--id NAME`: a tab that shows it is used, else
one is opened.

    qjsm chat-bridge.js list
    # deepseek   https://chat.deepseek.com/a/chat/s/...   DeepSeek
    qjsm chat-bridge.js --url https://chat.deepseek.com/ eval 'document.title'
    qjsm chat-bridge.js --url https://chat.deepseek.com/ eval 'location.href'

`eval` runs `Runtime.evaluate` with `awaitPromise` and `returnByValue`, so any
expression whose value is JSON-serializable works, including async ones:

    qjsm chat-bridge.js --url https://chat.deepseek.com/ eval '[...document.querySelectorAll("textarea")].map(e => e.id + ":" + e.offsetParent)'

### The two selectors every site needs

A site entry is, at its core, a host, a home URL and two CSS selectors:

- `input`: the prompt box (a `<textarea>`, or a `contenteditable` div for
  Gemini, Kimi, ChatGPT).
- `reply`: every assistant message. The bridge reads the **last** match.

Find them with `eval`, trying candidates until the right thing comes back:

    # is there a visible prompt box?
    eval '[...document.querySelectorAll("textarea")].filter(e => e.offsetParent).length'

    # what does the last assistant message look like to the bridge?
    eval 'document.querySelectorAll(".ds-markdown").length'
    eval '[...document.querySelectorAll(".ds-markdown")].at(-1).innerText'

`offsetParent` being non-null is the bridge's definition of "visible": hidden
duplicate inputs (mobile layouts) must not be picked.

### Doing a whole round trip with the primitives

`send "prompt"` does what `Chat.ask()` does: type, Enter, poll, print the
final text. `read` prints the latest reply without sending. Use `send` on a
throwaway chat:

    qjsm chat-bridge.js --url https://chat.deepseek.com/ send 'Reply with the single word: pong'
    qjsm chat-bridge.js --url https://chat.deepseek.com/a/chat/s/... read   # the address `list` shows

### Using a site that is not built in

`CHAT_BRIDGE_SITES` names a JSON file merged over the built-in `SITES` table
(`"$replace": true` drops the built-ins first, which tests use so they can never
route to a real site):

    {
      "mysite": {
        "host": "chat.example.com",
        "home": "https://chat.example.com/",
        "input": "textarea",
        "reply": ".assistant-message",
        "name": "My Site",
        "rank": 5
      }
    }

    CHAT_BRIDGE_SITES=./sites.json qjsm chat-bridge.js --url https://chat.example.com/ send 'pong?'

Open the site in the profile's browser first, log in, then try `send`.
Everything in [part 8](#8-recipes), "Add a site", builds on this.

---

## 4. Map of the source

All files live in `examples/chat-bridge/` and are installed next to the entry
script (`install_example(chat-bridge ...)` in the root `CMakeLists.txt`: a new
module file must be added to that list, or the installed script cannot import
it).

| file | role |
|---|---|
| `chat-bridge.js` | the program: sites, CDP, `Chat`, `Stats`, `Bridge`, the completions handler, the CLI |
| `tool-calls.js` | `extractCalls()`: tool calls out of reply text (JSON and Qwen XML) |
| `history.js` | `line()` / `formatCall()` (a message as typed text), `heldPrefix()` (does a chat hold the start of a request) |
| `chat-name.js` | chat names and designators `cb-xxxxxx`: `newId`, `titleFor`, `idIn`, `chatId` |
| `tabs.js` | tab records (`tabs/TARGET.json`): `loadTabs`, `saveTab`, `dropTab`, `reconcile`, `sessionTab` |
| `browser.js` | `ownBrowser()`: the bridge's browser, found by its profile's lock or started |
| `watch.js` | the journal of a watched chat: turn ids, cursors, comparing the page with it |
| `chats.js` | `Chats`: list, select, create, rename, delete the chats of a site in its sidebar |
| `attachments.js` | image, audio, file parts of OpenAI messages to `{ name, mime, b64 }` |
| `selftest.js` | a client that exercises a running bridge: chat continuity, tools, image, audio |
| `test-*.js` | unit tests, runnable with `qjsm test-X.js` |
| `test/` | `run.sh` (end-to-end on a fake site), `bind.sh` (named chats and watch), `cli.sh` (send/read/eval), `browser.sh` (the own browser), `chats-run.sh`, `probe.js`, `shape.js`, `test-chats.js`, `fake-site.html`, `fake-*-server.js` |
| `doc/` | this file, `PROVIDERS.md`, `HARNESS.md`, `PLANNER.md`, `DEEPSEEK-TOOLCALL.md` |

`history.js`, `chat-name.js`, `tool-calls.js` and `attachments.js` have no
dependency on the browser or on `lws.so`: they are plain functions on strings
and arrays, which is why they have fast unit tests. Keep new logic there when
it does not need a CDP session.

Inside `chat-bridge.js`, `chat.js`, `cdp.js` and `errors.js`:

| name | what |
|---|---|
| `SITES`, `ACTIVE` | the site table, and the same without entries that carry a `skip` reason |
| `resolveModel()` | the request's `model` string to `{ site, pick }` |
| `SiteRefusal`, `REFUSALS` (errors.js), `LIMIT_RE`, `LOGIN_RE`, `PAY_RE`, `parseReset()` (chat.js) | how a page's refusal is recognized and mapped to an HTTP status |
| `ERRORS`, `BridgeError`, `failure()` (errors.js) | the failures of the bridge itself and the one error shape |
| `CDP` (cdp.js) | one WebSocket to a tab or the browser |
| `Chat` (chat.js) | one tab: read, type, wait, navigate, rename, attach, ask |
| `toolPreamble()`, `TOOL_REMINDER`, `planPrompt()`, `newTurn()` | what text is typed |
| `recordChat()`, `loadItems()`, `resolveChat()`, `verifyChat()` | the chat records, a named chat and the check that it is the asked one |
| `Stats` | the counters, learned budgets, cooldowns, kept in `state.json` |
| `Bridge` | tab discovery, the tab pool, routing, `check()`, the model list, the status endpoints |
| `json()`, `refusalResponse()`, `holdIndex()`, `limiter()` | HTTP response helpers |
| `conversations()`, `watch()` | `/v1/conversations`, its items and the watch long poll |
| `completions()` | the whole `/v1/chat/completions` handler |
| `parseArgs()`, `main()` | the CLI |

---

## 5. Walkthrough: one request, end to end

This is the spine. Everything in part 6 is a zoom on one step.

A client posts:

    {"model":"deepseek","stream":false,"tools":[...],"messages":[
       {"role":"system","content":"..."},{"role":"user","content":"read x.js"}]}

`completions(bridge)` returns an async handler. In order:

1. **Parse.** Invalid JSON is 400. No `messages` is 400. `tools` is kept only
   if non-empty. Attachment parts (`image_url`, `input_audio`, `file`) are
   loaded once into `files` (`loadAttachments`); over the limits is 400.
2. **Per-request knobs.** `limiter(body)` builds the `max_tokens`/`stop`
   function. The headers `x-chat-bridge-timeout` and `x-chat-bridge-idle`
   override the timeouts. `req.signal` abort calls `cancel()`, which sets a
   flag and `interrupt()`s the running ask.
3. **Pick the site.** For a plain name, `resolveModel()` gives `{ site, pick }`
   (404 `model_not_found` for an unknown name, 400 if a `site/model` pick is
   not supported). For `auto[:axis]` the handler loops over
   `bridge.route(axis, ...)`, the ready sites best first, and calls `attempt()`
   for each until one does not fail before producing text.
4. **`attempt(name, ctx, pick)`** is one try on one site:
   1. read the tool format (header or site entry) and the `force` header;
   2. refuse pay-as-you-go sites unless `--allow-paid` (402);
   3. refuse a site on cooldown (its stored refusal, with `Retry-After`);
   4. `bridge.acquire(name, messages, pick)`: get a free tab (below);
   5. `planPrompt(messages, chat, pick, format)`: continue or replay;
   6. check the capability for attachments (400 `attachments_not_supported`);
   7. if the plan is fresh, `chat.newChat(pick)` navigates to a clean chat;
   8. build the text: the prompt, plus `TOOL_REMINDER` when there are tools,
      plus `toolPreamble()` in front on a fresh chat;
   9. check `maxReplay` (after a failover) and the site's `maxPrompt`;
   10. `chat.ask(full, { files, timeout, idle })` returns an async generator.
5. **Collect the reply.**
   - *Not streaming:* iterate the generator to the end. On a `SiteRefusal`
     the tab history is cleared, the refusal recorded (`bridge.refused`: cooldown,
     learned budget, retiring the tabs) and the answer is the matching HTTP
     error. On success `toMessage(text)` runs `extractCalls()`; with calls
     the answer is `finish_reason: tool_calls`, else the text (cut by
     `limit()` for `max_tokens`/`stop`). `remember(msg)` stores the assistant
     message in `chat.history`: the chat now holds `messages + reply`.
   - *Streaming:* the handler first waits for the **first** text so that a
     refusal can still be a real HTTP status. Then it emits SSE chunks as the
     text grows (append-only, held back before anything that could start a
     tool call, see `holdIndex()`), and at the end the tool calls as one
     `tool_calls` delta plus a final chunk with `usage` and `[DONE]`.
6. **Housekeeping.** `recordChat()` notes the chat URL in `chats.json` and
   renames it in the sidebar (the tab is marked `closing` meanwhile);
   `bridge.release(chat)` frees the tab and wakes
   anyone waiting; `Stats.record()` counts the request. Headers `x-routed-via`,
   `x-request-id`, `x-response-ms`, `x-chat-bridge-context`, and the learned
   rate limit are attached to the answer.

---

## 6. The parts in depth

### 6.1 `CDP`: a WebSocket and a map of promises

`CDP.open(wsUrl)` opens the tab's `webSocketDebuggerUrl` with
`WebSocketStream`. `send(method, params)` assigns an incrementing `id`, writes
`{id, method, params}` and returns a promise stored in `#pending`. The reader
loop `#read()` concatenates incoming text until it parses as one JSON message
(a frame can arrive in pieces), then resolves or rejects the promise whose `id`
matches (`msg.error` rejects). Messages without a matching id (CDP events)
are ignored: the bridge never subscribes to events, it polls the DOM instead.
When the socket ends, every pending promise is rejected and `closed = true`;
`acquire()` drops closed chats from the pool.

`eval(expression)` wraps `Runtime.evaluate` and turns `exceptionDetails` into a
thrown `Error`. Almost everything the bridge does to a page is a string of
JavaScript passed to `eval()`. When you add page logic, remember it is a
template string: use `JSON.stringify(value)` to embed data (selectors,
prompts, files), and escape backslashes and backticks inside the string
(see `readReply()`, which builds fences from `\\x60`).

Chrome omits the port in some WebSocket URLs when it was asked with a `Host:`
header; `Bridge.ws()` puts the port back.

### 6.2 `Chat`: one tab

State: `history` (the messages believed to be in the open chat), `dirty`
(anything typed since the page was loaded), `model` (the model picked on the
site), `stopped` (set by `interrupt()`), `busy`, and `#tail`, a promise chain
that serializes asks on the tab.

**Reading the page.**

- `readReply()` finds all elements matching the site's `reply` selector and
  returns `{ count, text }` of the last. It uses `innerText`, which keeps
  line breaks but **loses code fences and keeps a code block's copy-button
  labels**, so the function puts the fences back: for every `<pre>` inside the
  message, the raw text is replaced by `` ```lang\ncode\n``` `` (the language
  from a `language-xxx` class). This matters because tool calls are fenced
  blocks.
- `pageState()` returns `{ href, lines }` (the URL and the visible text split
  into trimmed non-empty lines). A page in the middle of a navigation has no
  body and no execution context; that is mapped to the empty state
  `{ href: '', lines: [] }`, not an error. The empty `href` is the signal
  "look again next poll".
- `waitInput(ms)` polls (300 ms) until a *visible* element matches `input`,
  failing after 20 s with "input field not found, selector outdated?".
- `hasDraft()` / `keepDraft()`: text in the prompt box which the bridge did not
  type is never navigated away from (409 `input_busy`; a send sets it aside and
  puts it back, draft.js,
  `x-chat-bridge-input-wait` waits for it to go).
- `inputEmpty()` reads `.value` or `.innerText` of the visible input. "The page
  took the prompt" is defined as: the input became empty.

**Starting a chat: `newChat(model)`.** If the tab is `dirty` or has another
model, it navigates to `startUrl(model)` (the site's home, or the site's
`pick.url` template with `{model}`), sleeps, waits for the input, picks the
model from a menu when the site has `pick.open`/`pick.option` selectors
(`pickUi()`: click the opener, then poll for a visible option whose text contains
the name), runs the site's optional `reset` script (a known start state, e.g.
leaving an image mode), then sets `dirty = false`, clears `history`. A clean
tab with the right model is kept as it is. The `dirty = true` before
navigating is deliberate: if the pick fails halfway, the tab is navigated
again next time.

**Typing and waiting: `#ask(prompt, o)`**, an async generator that yields the
reply text each time it changes. Steps 1 to 5 are in `#ask`, the waiting of step
6 is `#reply`, which also reads the reply of a turn asked again:

1. `stopped = false`, `dirty = true`, wait for the input; upload `o.files` via
   `attach()` if any.
2. Snapshot `before = readReply()` and the page state. `seen` is the set of
   visible lines before sending, `startPath` the URL path.
3. Focus the input and `Input.insertText` the prompt. (insertText fires the
   page's own input handlers, so React/Quill editors register the text; it
   needs no clipboard and no window focus.)
4. Press Enter with real `Input.dispatchKeyEvent` events (`keyDown` with
   `text: '\r'`, then `keyUp`). Up to 4 times, 3 s each, until `inputEmpty()`.
   Before every Enter it checks that the **prompt box has the focus**; if
   focus is somewhere else (an Upgrade dialog, say) it clears the input and
   throws `SiteRefusal('not_accepted')`: pressing Enter on a focused button
   would activate it.
5. If the input never emptied, clear it and throw whatever `refusal()` finds
   in the page, else `not_accepted` ("a dialog in the way? try: eval").
6. Poll every 400 ms until the deadline (`o.timeout` > site `timeout` >
   `--timeout`). If nothing differs from `before` (same count and text), check
   `refusal()` and continue. Otherwise, when the text changed, `yield` it and
   reset the idle clock; when it did not change for the idle time (`o.idle` >
   site `idle` > `--idle`), return: **the reply is "finished" when it has not
   changed for `idle` seconds**. There is no portable "done" signal across
   sites (stop buttons differ and change), hence the timer; a site with a
   `busy` selector (kimi's stop button) is not finished while that shows.
   If no reply
   appeared at all, throw "no reply seen before timeout".

`ask()` wraps this so asks on one tab run one after the other (`#tail`), and
`finally` releases the next waiter even if a consumer abandons the generator.

**Recognizing refusals: `refusal(state, seen, prompt, startPath)`.** After a
send, and on every poll that shows no new reply, the page text is checked:

- the path changed to something matching `PAY_RE` (`/checkout`, `/billing`,
  `/pricing`, `/subscribe`, `/upgrade`, ...) gives `payment_page` (HTTP 402,
  cooldown 300 s): *the bridge never buys anything*;
- the path changed to something matching `LOGIN_RE` gives `login` (401, 30 s);
- otherwise the **new** visible lines (not in `seen`, not lines of the prompt:
  the user bubble echoes them) are tested against `LIMIT_RE`, a German and
  English pattern for "message limit reached", "too many requests", "out of
  messages"... A hit gives `rate_limit` (429); the reset time comes from
  `parseReset()` ("in 3 Stunden", "after 45 minutes") or defaults to 900 s.

The tests are on *new* text only so that an old banner on the page does not
refuse every later request. If a site starts misclassifying, `LIMIT_RE` is the
first suspect; `eval` the page text and test the regex by hand.

**Other page operations.**

- `rename(title)` renames the open chat in the sidebar like a person does:
  hover the entry, click its "..." button (the right-most visible
  button-like element near the entry), click the Rename menu item, type,
  Enter, read the entry back. It never throws; it returns `{ ok, why }`. Real
  mouse events (`Input.dispatchMouseEvent`) are used because hover menus react
  to those, not to `.click()`. The per-site `rename` entry can be `true` or
  `{ entry, more, item }` to override the selectors.
- `attach(files)` builds `File` objects in the page from base64, puts them in
  the first `input[type=file]` whose `accept` takes each, through a
  `DataTransfer`, and dispatches
  `input` and `change` events. No local path is needed, so it works with a
  browser on another machine. `attachOpen` names a button to click first when
  the input only exists after that; `attach` overrides the selector. Then it
  waits `1.5 s + 0.5 s/MB` for the upload to settle.
- `abandon()` is for a client that went away: the site keeps generating until
  the page is left, so the tab is marked dirty and navigated home.
- `held(messages, model)` and `continues()` ask whether this tab holds the
  start of a request (part 6.5).

### 6.3 `Bridge`: tabs, the pool, and what a site is allowed to do

**Finding tabs.** `tabs()` is `GET /json` filtered to `type == 'page'`.
`siteOf(tab)` matches a tab's URL host with a site's `host`. `attach(tab, site)`
opens a CDP session, runs `Runtime.enable`, and turns on
`Emulation.setFocusEmulationEnabled` so the page believes it has focus: no
need to raise the window, no keyboard focus stolen from the user.

**Opening tabs: `open(name)`** (serialized by `#opening`). Unless `--new-tabs`,
it looks for a blank tab not already owned (`BLANK_RE`: `about:blank`, the
new-tab pages of Chrome, Edge, Brave), attaches to it and navigates it to the
site's home (`borrowed = true`). Otherwise it creates one with
`Target.createTarget({ background: true })` over a browser-level CDP session.
Tabs showing a site (the user's own chats) are never touched.

**The pool: `acquire(name, messages, model)`.** Per site, a list of `Chat`s.
It loops:

1. drop tabs whose socket closed;
2. among the non-busy tabs choose, in this order: the tab that already holds
   the start of the request (`continues`), else an idle tab that already has
   the right model, else any idle tab;
3. if none and the site has fewer than `--max` tabs (counting those being
   opened), open one;
4. if there is one, mark it `busy` and return it; otherwise wait on `waiters`
   until a `release()` wakes everybody, and loop again.

Before step 2 takes another tab, `comingFree()` (tabs.js) is asked: a busy tab
that holds this conversation and is about to be free (its client left, or it is
answered and still being recorded, `closing`) is waited for.

`release(chat)` clears `busy`, closes the tab if it was `retired` meanwhile
(`dispose()`: a borrowed tab goes back to `about:blank`, a created one is
closed), and wakes the waiters. `closeAll()` runs on SIGINT/SIGTERM.

**Refusals and cooldowns.** `refused(name, err)` stores a cooldown
(`until = now + retry`) in memory and in `state.json`; a `rate_limit` also
calls `stats.limited()` (to learn the budget) and `retire(name)`, which closes
the site's idle tabs (a tab at its limit cannot take a prompt; busy ones are
retired on release). Tabs that can still take a prompt, or wait for a login,
are never closed. `cooling(name)` returns the active cooldown (and clears an
expired one).

**Health.** `status(id)` is `billing_guard`, `logged_out`, `rate_limited`,
`invalid` or `healthy`. `invalid` means the last `check` failed less than an
hour ago and no request has worked since: auto routing then skips the site
while a request to it by name still goes through.

**`check(name)`** is the selector self-test: a fresh chat, wait for the input,
send `CHECK_PROMPT` ("Reply with the single word: pong"), expect any text. It
stores `lastCheck` with the stage it reached (`input`, `send`, `reply`,
`done`). It costs one message of quota. `POST /v1/check` and `chat-bridge.js
check` call it.

**Routing: `route(axis, { tools, session, vision })`.** The candidates are the
healthy, auto-eligible sites (`auto !== false`), tool-capable when the request
has tools and vision-capable when it has attachments. Each gets

    score = w0·reliability + w1·speed + w2·smart + w3·cheap

with `reliability = (ok+1)/(requests+2)` (a prior, so an untried site is
neither trusted nor condemned), `speed = 1/(1 + median_ms/20000)`, `smart` from
the static `rank` (1 = best, from PROVIDERS.md verdicts), and `cheap =
1/(1 + requests/50)` so free quotas wear evenly. The axis picks the weights
(`smart`, `fast`, `reliable`, `cheap`, `balanced`). A conversation with an
`x-session-id` (or `x-chat-bridge-conversation`) header sticks to the site that
last answered it as long as that site is ready. `completions()` walks the list;
a failure before any text moves to the next site and replays the
conversation there as one transcript (`maxReplay` bounds that).

**The model list.** `siteModels()` builds one entry per site (plus one per
entry of the site's `models` array, `site/model`) in the shape of a freellmapi
gateway: `capabilities`, `execution_status` (`ready`, `exhausted` on cooldown,
`needsKey` for a login or the billing guard), `context_window`,
`max_prompt_chars`. `autoModels()` adds `auto` and `auto:AXIS`. This is what
ollama-repl reads ([HARNESS.md](HARNESS.md)).

### 6.4 `Stats`: counters that survive a restart

`state.json` (see part 7) holds, per site and month: `requests`, `ok`, `failed`,
`refusals` by kind, `promptChars`, `replyChars`, `tokens` (estimated at 4
characters per token), the latencies of the last 20 answers, `lastOk`,
`lastError`, `lastCheck`, and two learned values:

- `sent`: messages sent since the last limit (or since the start);
- `learned.budget`: what the site took before it refused. When a `rate_limit`
  arrives, `limited()` stores `sent` as the budget and resets `sent` to 0, so
  `budget()` can report `requests_remaining_pct` and `/v1/quota-forecast` can
  predict a low balance. A fresh install knows nothing until a site has
  refused once. `learned.windowSec` is the reset time the site's notice
  named.

A new month resets the counters, not the learned limits. Cooldowns are saved
too, so a restart does not forget a limit that is still running. `save()`
writes a `.tmp` file and renames it (atomic); a failing save is ignored.

### 6.5 Context handling: when does a request continue a chat?

OpenAI clients send the whole message list every time. The page already holds
most of it. Retyping all of it every turn would be slow, wasteful and would
fill the site's chat list with copies, so the bridge tracks what each tab
holds.

`chat.history` is the message list the open chat is believed to hold, including
the assistant reply just produced (`remember(msg)`). On a request,
`heldPrefix(history, messages)` (in `history.js`) returns how many messages are
already held, or -1:

- the history must be a *prefix* of the request: same length-so-far, same
  roles, same text per message (`line()`), where **a tool result is not
  compared**, because clients clip old results to save context and the page saw
  the real one;
- what follows must be new *input*: user turns and tool results (several
  results of one round arrive together), **never an assistant turn**, which
  would be a conversation that went another way.

If `held >= 0`, `planPrompt()` returns only `messages.slice(held)` typed with
`line()` (`fresh: false`), and the page's own conversation carries on. If
`held == -1`, the whole list is flattened into one prompt (`System: ... User:
... Assistant:`, or the bare text for a single message) and `newChat()` starts
a clean chat (`fresh: true`). `/clear`, an edited or rewound history, another
conversation, a compaction, a different model: all fail to match and start a
new chat, so the client needs no signal for them.

After any error the tab's `history` is cleared (`chat.history = []`), so the
next request replays the transcript instead of trusting a half-sent state.
When `max_tokens` or `stop` cut a reply, the chat holds more than the client
got, so the history is cleared as well.

`line(m, format)` renders one message as typed text: a `tool` message becomes
`[tool result]\n...`, an assistant message with `tool_calls` becomes the calls in
the asked format (`formatCall()`), anything else its text. The unit tests in
`test-history.js` are the best spec of the matching rules; extend them when
you change them.

The response header `x-chat-bridge-context` says which way a request went:
`continued` or `replayed`. `selftest.js` uses it.

### 6.6 Tool calling, emulated

Web chats have no tool API, so the contract is carried by text.

**Asking.** A site with `fileBlocks` (deepseek) is also asked to write files and
patches as `WRITE_FILE:` / `PATCH_FILE:` code blocks ([SPEC](SPEC.md),
"File blocks"). On a fresh chat `toolPreamble(tools, format)` goes in front of the
first prompt. It tells the model it is the engine of an automated agent with no
human reading, lists every tool (`name: description` and its JSON schema),
shows the call format with a worked example built from the first tool's schema
(`exampleCall()`), plays a short fake exchange, and forbids prose descriptions
of calls and claims of having no tools. The wording is defensive on purpose:
several sites wrap their own system prompt around ours and answer "I have no
such tools"; the text therefore says whose tools these are. `TOOL_REMINDER(format)`
is appended to **every** prompt of a request with tools, including continuation
turns, because what is read last wins.

Two formats exist (`toolFormat` of the site, or the request header
`x-chat-bridge-tool-format: json|xml`, default `json`):

    ```tool_call
    {"name":"read_file","arguments":{"path":"x.js"}}
    ```

    <tool_call>
    <function=read_file>
    <parameter=path>
    x.js
    </parameter>
    </function>
    </tool_call>

The XML is the format Qwen3-Coder models are trained on. It needs no JSON
escaping, which is where weaker models fail on multi-line arguments.

**Reading.** `extractCalls(text, tools)` (in `tool-calls.js`) accepts both
**whatever was asked**, since a model that ignores the request falls back to
its trained format.

- XML first (`xmlCalls`): find `<function=NAME>` (or `<function name="NAME">`),
  take everything up to `</function>`, `</tool_call>`, the next `<function`
  or the end of the text; inside, `<parameter=KEY>VALUE` up to the closing tag
  or the next parameter. Values are strings, turned into numbers, booleans or
  parsed JSON per the tool's schema type. A missing closing tag is tolerated.
  The matched ranges are then blanked out of the text, so a JSON object
  *inside a parameter value* is not read as a call of its own.
- DeepSeek's DSML markup is read too ([DEEPSEEK-TOOLCALL.md](DEEPSEEK-TOOLCALL.md)),
  and the file blocks become `write_file` / `edit_file` calls when the request
  has such a tool.
- Then every top-level `{...}` object in the remaining text is parsed (a small
  scanner that respects strings and escapes) and passed through `callOf()`,
  which accepts `{"name":..,"arguments":{..}}`, `parameters`/`args`/`input`,
  arguments as a JSON string, flat arguments (the schema's keys directly on the
  object), `tool`/`tool_name` for the name, and the OpenAI shape
  `{"function":{...}}`.
- A call is dropped when the tool is unknown or a required argument is
  missing. Non-breaking spaces and line separators that rendered code blocks
  contain are normalized first. Results are sorted by position in the text.

**Delivering.** Whether a reply holds calls is only known once it is whole, so
`holdIndex()` limits what is streamed: text up to the first `{`, ` ``` `,
`tool_call`, `<tool_call`, `<function`, `<｜` (DSML), `WRITE_FILE:` or
`PATCH_FILE:` (or the start of one, which the next poll may complete) is
streamed, the rest is held. The calls are then
emitted as one `tool_calls` delta and `finish_reason: tool_calls`. A reply with
calls cannot move to another site any more, and `max_tokens`/`stop` never cut a
tool call.

### 6.7 Streaming and limits

`stream: true` returns Server-Sent Events built by hand
(`data: {chat.completion.chunk}\n\n`, ending with a chunk carrying
`usage` and `data: [DONE]`). Only **append-only growth** is streamable:
when a site re-renders markdown and earlier text changes, the new text waits
until it is append-only again.

`limiter(body)` returns a function `text => { text, finish }`:
`max_tokens` cuts at four characters per token (`finish: length`), the first
`stop` string ends the text (`finish: stop`). `limit.hold` is the longest
stop string minus one: a stop string can arrive split over two polls, so that
many trailing characters are withheld from the stream. When a stream is cut
and has no tools, the site's generation is stopped by `abandon()` (navigating
home).

A client that disconnects triggers `cancel()` through `req.signal` and the
stream's `cancel`; the request is not counted as a site failure.

### 6.8 Attachments

`attachmentParts(messages)` walks the content arrays: `image_url` (a `data:`
URL, or http(s) to be fetched), `input_audio` (`{ data, format }`), and `file`
(`file_data` as a data URL). `loadAttachments()` fetches remote URLs, enforces
`MAX_FILES` (5) and `MAX_BYTES` (20 MB) and throws errors with a `.code`
(`too_many_attachments`, `attachments_too_large`, `invalid_attachment`).

Only the attachments of the messages that are *actually sent* are uploaded:
on a continuation, the earlier ones are already in the page.
The site must have the capability of every kind sent (`vision` images, `audio`,
`files` the rest; else 400
`attachments_not_supported`), unless the request carries `x-chat-bridge-force:
1`, which exists so `selftest.js` can try unmarked sites.

### 6.9 Naming and managing the chats

Every chat the bridge creates stays in the site's sidebar. To make them
findable, `recordChat()` runs after each reply: once the chat has its own URL
(not the home page) it is appended to `chats.json` with a designator `cb-xxxxxx`
(`newId()`, sent back as `x-chat-bridge-chat-name`), and, for sites with a `rename` entry (and unless `--no-rename`),
renamed in the sidebar to `titleFor(id, label)` (label: `x-session-name`, else
`x-session-id`; the plain name, without the designator). The id of a session's record is the session name. A rename that did not stick
is tried once more 5 s later (`Chat.rename()`), and after later replies, three
times at most.

`chats.js` (`Chats`) is the module for working on those chats independently of
a request: `list()`, `current()`, `create()`, `select(ref)`, `rename(ref,
title)`, `designate()`, `delete(ref)`. It takes any object with `send` and
`eval` (a CDP session), so it can be tested on its own (`test/chats-run.sh`).
`delete` is guarded to chats that carry a designator. Its per-site knowledge
(chat URL path, entry selector, menu texts) lives in `PATHS`, `ENTRIES`, `ITEM`
and the site's optional `chats` entry. The bridge's own `Chat.rename()` still
duplicates part of `Chats.rename()` (see `TODO.md`).

---

## 7. State on disk, environment, headers

**Files**

| path | content |
|---|---|
| `~/.cache/chat-bridge/state.json` (`$CHAT_BRIDGE_STATE`) | `Stats`: counters, learned budgets, cooldowns |
| `~/.cache/chat-bridge/chats.json` | the chats the bridge made or adopted, see the comment above `loadChats()` |
| `~/.cache/chat-bridge/items/` | the last read history of a conversation, one file each, plain text |
| `~/.cache/chat-bridge/watch/` | the journal of a watched chat (turn ids, cursors), plain text |
| the browser profile (`--user-data-dir`) | the logins; the only credential store |

Deleting `state.json` forgets learned limits and cooldowns; deleting
`chats.json` forgets which chats are the bridge's (the sidebar entries stay).

**Environment**

| variable | effect |
|---|---|
| `CHAT_BRIDGE_SITES` | JSON file merged over `SITES` (`"$replace": true` replaces) |
| `CHAT_BRIDGE_STATE` | path of `state.json` |
| `CHAT_BRIDGE_PROFILE` | profile directory of the bridge's browser |
| `CHAT_BRIDGE_BROWSER` | its executable (default: google-chrome or chromium in `PATH`) |
| `CHAT_BRIDGE_BROWSER_ARGS` | more arguments for it |
| `CHAT_BRIDGE_ALLOW_PAID` | `1` = same as `--allow-paid` |
| `HOME` | base of the default cache directory |

**Site entry fields** (all optional except `host`, `home`, `input`, `reply`):
`name`, `rank` (routing order, 1 best), `billing` (`'metered'` = pay-as-you-go,
refused without `--allow-paid`), `auto: false` (never picked by `auto`),
`capabilities` (`tools`, `vision`, `audio`, `files`, `reasoning`, `stream`), `toolFormat`
(`'xml'`), `context` (window in tokens), `maxPrompt` (characters per message),
`timeout` / `idle` (seconds), `models` (names offered as `site/model`),
`pick` (`{ url }` template with `{model}`, or `{ open, option }` selectors),
`reset` (script run after `newChat`), `rename` (`true` or `{ entry, more, item }`),
`attach` / `attachOpen` (file input and the button that reveals it), `chats`
(overrides for `chats.js`), `skip` (a reason; the entry is kept but never used).

**Request headers read by the server**: `x-session-id` /
`x-chat-bridge-conversation` (sticky routing, designator title),
`x-chat-bridge-timeout`, `x-chat-bridge-idle`, `x-chat-bridge-tool-format`,
`x-chat-bridge-force`, `x-chat-bridge-chat` (`new`, id or URL),
`x-chat-bridge-input-wait`, `x-session-name` (the session: its chat and title, DESIGN.md "Sessions, chats and tabs").

**Response headers set**: `x-routed-via` (`site/model`), `x-request-id`,
`x-response-ms`, `x-chat-bridge-context`, `x-fallback-attempts`,
`x-fallback-trail`, `x-ratelimit-limit|remaining|reset` (once a budget is
learned), `retry-after` on a refusal, and for a chat
`x-chat-bridge-chat-id`, `-url`, `-name` and `x-chat-bridge-warning`.

**Error mapping** (`REFUSALS`): `rate_limit` 429 `rate_limit_exceeded`, `login`
401 `login_required`, `not_accepted` 502 `prompt_not_accepted`, `billing` 402
`paid_site_blocked`, `payment_page` 402 `payment_page_reached`. The bridge's own
failures are in `ERRORS`; the whole table is in [DESIGN](DESIGN.md),
"Errors". An unknown model is 404, bad input 400.

---

## 8. Recipes

### Add a site

1. Log in to the site in the bridge's browser profile. Open it in a tab.
2. Find the selectors by hand (part 3): a visible `input`, a `reply` that
   matches only assistant messages. Check that the last match grows while the
   model answers and that a copy button's text does not pollute it.
3. Put an entry in a JSON file and run
   `CHAT_BRIDGE_SITES=./site.json qjsm chat-bridge.js --url HOME-URL send 'Reply with the single word: pong'`.
4. Fix what breaks. Common: the site needs a terms dialog accepted by you once;
   the prompt is typed but never sent (the box keeps its text; check what the
   page expects, see the notes in `PROVIDERS.md`); the reply selector also matches the user bubble.
   `PROVIDERS.md` lists the quirks found on the built-in sites; read it first.
5. Start `serve` and run `POST /v1/check` for the site, then
   `qjsm selftest.js --force NAME` to learn which of tools, image and audio work.
6. Move the entry into `SITES`, give it a `rank` and `capabilities` from what
   the selftest reported, and add a row to `PROVIDERS.md` and the site
   table.

### A site's selector rotted

Symptom: `check` fails at stage `input` ("input field not found, selector
outdated?"), `send` ("the reply selector matched no text", "no reply seen before
timeout"). Open the site, `eval` candidates (part 3), update `input` or
`reply` in `SITES`. A failed check marks the site `invalid` for an hour; a
working request clears that.

### A site refuses wrongly or not at all

`eval` the page text (`document.body.innerText`) at the moment of the
refusal and test it against `LIMIT_RE` in a QuickJS or browser console. Add the
site's phrase to `LIMIT_RE` (it is a German/English union); keep it
specific enough not to match ordinary replies, because only *new* lines are
tested but a model can write the phrase "usage limit" in an answer. If the
reset time is in the notice, make sure `parseReset()` understands its unit.

### Make a model obey tools better

Start from `selftest.js` (`qjsm selftest.js --force --stages tools SITE`): it
tries `json` and `xml` separately and prints what the model wrote when it did
not call. Then adjust in this order: the format (`toolFormat: 'xml'` on the
site), the wording of `toolPreamble()`/`TOOL_REMINDER` (global, so rerun the
selftest on every tool-capable site), the parser (`tool-calls.js`, add the
shape you saw to `test-tool-calls.js` first). Prefer accepting a shape in the
parser over asking harder in the prompt.

### Add a new tool call shape

1. Add the sample text to `test-tool-calls.js` as a failing case
   (`qjsm test-tool-calls.js`).
2. Teach `callOf()` (object shapes) or `xmlCalls()` (tag shapes) the shape.
3. Check `holdIndex()`: if the shape starts with a new marker, streaming must
   hold it back, or the marker leaks into the text.
4. `qjsm test-tool-calls.js`, then `test/run.sh`.

### Add a response header or a request option

Response: in `hdr()` inside `attempt()`. Request: read it at the top of
`attempt()` (like `format`/`force`) or in the handler (like `over`). Put it
in the tables of this document and in the HTTP section of `SPEC.md`, and add a
probe case to `test/probe.js`.

### Add an HTTP endpoint

In the `fetch(req)` handler of `serve()` inside `main()`: a `path ==` branch
(`/conversations` has its own function, `conversations()`).
The path has `/v1` stripped. Use `json()` for the answer. Keep the endpoint
loopback-only like the rest: it types into logged-in sessions and has no
authentication.

### Change what is typed

`planPrompt()` and `line()` decide the text of a turn; `toolPreamble()` the
first prompt of a chat with tools. Any change to the *text* of earlier turns
must keep `line()` the single source for both history matching and typing, or
matching breaks silently and every turn becomes a new chat. `selftest.js`'s
chat stage catches exactly that regression.

### Debug one request

- `x-routed-via`, `x-chat-bridge-context`, `x-response-ms` on the answer tell
  you where it went and whether it continued.
- `GET /v1/providers` shows status, tabs `{ open, busy }`, median latency,
  the last error, the last check; `GET /v1/chats` the chats made; `GET
  /v1/usage` the month.
- The tab is a normal tab: look at it. In the real browser the background tab
  shows what was typed and what came back. For a closer look, `eval` against
  it while the bridge is idle (the CLI attaches a second CDP session to the same
  tab; do not do this while the bridge is mid-request on that tab).
- `HOLD=1 test/run.sh` reproduces the setup without a real site.

---

## 9. Pitfalls

- **`innerText` is not the markdown.** It drops code fences and keeps UI
  labels such as "Copy". `readReply()` restores fences from `<pre>`; any new
  site with its own code-block widget may need its `reply` selector to point
  at a node that excludes the toolbar.
- **Visible means `offsetParent`.** Hidden duplicates of the prompt box exist
  on many sites. Always select with `.find(e => e.offsetParent)`.
- **Enter only in the prompt box.** `#ask` checks focus before each Enter and
  refuses otherwise. Do not add a code path that presses Enter without that check.
- **`Page.navigate` is how you stop a generation.** There is no reliable stop
  button across sites, hence `abandon()`. A tab that was `abandon()`ed is
  `dirty` and the next request navigates again.
- **History is a belief, not a fact.** If you add any code path that can leave
  a chat in an unknown state, clear `chat.history`.
- **Do not compare tool results in `heldPrefix()`** and do not compare
  assistant text loosely: both rules were learned from real clients (clipped
  results, edited replies).
- **Tool calls and streaming conflict.** Text with a possible call start is
  held, so a request with tools shows no text at the start of a call. Do not
  stream tool call text to the client; it would arrive twice.
- **Template strings in `eval()`.** Backslashes and backticks inside the
  expression are the bridge's, not the page's; embed data with
  `JSON.stringify`. A stray quote ends up as an evaluation error in the *page*
  and surfaces as `Error: SyntaxError` from `CDP`.
- **Navigation races.** Right after `Page.navigate` the old page may still
  answer `eval`. `newChat()` sleeps 500 ms then waits for a visible input;
  `pageState()` swallows errors during a navigation. Prefer polling a
  condition over a fixed sleep when you add steps.
- **Quota is real.** Every `send`, `check`, selftest stage and test against a
  live site costs a message. Prefer the fake site for development, and use the
  selftest's `--stages` to spend only what you need.
- **Metered sites** (`billing: 'metered'`, now openrouter) cost money; they are
  refused without `--allow-paid`, and `selftest.js` and `check` honour that.
- **Never click anything the site did not name.** The only clicks are the
  prompt box, the configured model menu, the sidebar rename/delete menus and an
  `attachOpen` button. A site that shows an Upgrade or consent dialog is a
  job for the human.
- **A new module file must be in the install list** (`install_example(chat-bridge
  ...)` in `CMakeLists.txt`), or the installed `chat-bridge.js` fails to import
  it. Imports of `../../lib/X.js` are rewritten at install time; do not
  invent another import style.

---

## 10. Testing

| what | how |
|---|---|
| parser | `qjsm test-tool-calls.js` |
| history matching and replay text | `qjsm test-history.js` |
| watch journal: ids, comparing with the page | `qjsm test-watch.js` |
| designators | `qjsm test-chat-name.js` |
| attachments | `qjsm test-attachments.js` |
| the whole bridge against a fake site | `test/run.sh` (needs `google-chrome` or `$CHROME`) |
| the chat-management module | `test/chats-run.sh`, `qjsm test/test-chats.js` |
| named chats, conversations, watch | `test/bind.sh` |
| `send`/`read`/`eval` with `--id`/`--url` | `test/cli.sh` |
| finding and starting the own browser | `test/browser.sh` |
| a real bridge against real sites | `qjsm selftest.js [--force] [site...]` |

`test/run.sh` starts a throwaway headless Chrome (own profile, CDP port 9333),
serves `test/fake-site.html` on several ports (`localhost` and `127.0.0.x` count
as different "sites"), writes a `sites.json` with `"$replace": true` so a test
can never reach a real provider, starts the bridge on 18089 and runs
`test/probe.js`, then `test/shape.js`, then `selftest.js` against the fake page
that behaves like a model. Ports are overridable (`CDP_PORT`, `SITE_PORT`,
`BRIDGE_PORT`). Its last step reads the bridge through the ollama-repl
harness and reports a failure ("the harness does not read the bridge") when
there is none at `$OLLAMA_REPL` (default `~/Sources/phalanx/repl.js`): that
failure is the environment, not the bridge.

**The fake site** is a single HTML file. The prompt text carries markers that
pick the behaviour: `[[pong]]`, `[[stream]]`, `[[tool]]` / `[[flat]]` /
`[[xml]]` (tool call shapes), `[[limit]]` (a daily-limit notice), `[[ignore]]`
(never takes the prompt), `[[medium]]` / `[[slow]]` (reply speed), `[[late]]`
(text, then a tool call). Without markers it behaves like a small model for
`selftest.js`: it remembers a "code word", calls `get_secret_number` in the
asked format, names a tool result, and says "green" for an image. Its layout
changes when opened as `127.0.0.1` instead of `localhost` (another reply class),
which stands in for a site that changed its markup. Add a marker there when you
need a new page behaviour, and document it in the header comment of the file.

**Writing a probe case.** `test/probe.js` is a flat list of `check(name, fn)`
calls using `say(text, extra, headers)`. Add the page behaviour to the fake
site, then assert on status, headers and JSON. Keep each case independent: the
tabs are shared, and a case that leaves a tab dirty only costs a navigation.

**Order matters in `run.sh`.** The limit test of the probe puts the fake site
on cooldown, which later steps (the shape test) rely on, and `selftest.js` runs
on `fakename` precisely so it is not affected.

### What the test scripts cover

`test/browser.sh` checks the own-browser rule and `test/bind.sh` chat binding, both headless against the fake site;
`test/chats-run.sh` checks `chats.js`. The unit tests are `qjsm test-X.js` (tool calls, history, chat names,
attachments, watch).
`bind.sh` also scripts that site (replies, limits, captcha, a person's turn, a fake clock read with `--clock FILE`),
see [doc/PLANNER.md](PLANNER.md) section 6.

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

---

## 11. Project conventions

- **Language.** Code, comments, commit messages and docs are English.
- **Comments.** Lowercase start, short, no semicolons in prose; block comments
  explain *why* and the failure a rule was learned from (the existing comments
  are the style guide; the `comment-style` skill formalizes it).
- **Record the decision before the code.** A new behaviour, header, format or
  default goes into `doc/SPEC.md`, `doc/DESIGN.md` or `TODO.md` first, and is
  corrected there if the code changes. The docs must never describe
  something other than what the code does.
- **TODO.md** holds open threads and the Done list; update it in the same
  change. Bugs found on the way go to `examples/chat-bridge/BUGS`, in the format
  described in the root `CLAUDE.md`, and are removed once fixed.
- **ChangeLog.** chat-bridge has its own GNU style `ChangeLog` in this example's
  directory, paths relative to it; a change outside `examples/`, such as
  `CMakeLists.txt`, is logged in the root one.
- **Commits.** Stage files by name, never a whole directory: the working tree
  may hold other people's edits. No attribution trailers in this project.
- **Do not break the quota.** Prefer the fake site, keep `--max` small, and
  never loop against a live site.
