# chat-bridge

`chat-bridge.js` drives a chatbot **web page in a real browser** over the
Chrome DevTools Protocol (CDP) and exposes it either on the command line or
as an **OpenAI-compatible HTTP endpoint**. Any OpenAI client, ollama-repl
included, can then use the free web tiers of DeepSeek, Qwen, Gemini, Kimi,
ChatGPT, Duck.ai, DeepAI, OpenRouter, Mistral and Z.ai as if they were an API.

It exists because those sites have no (free) API, only a chat page that is
logged in once in a browser. The bridge types into that page and reads the
answer back out of the DOM.

## Run

Needs `qjsm` with this repository's `lws.so`, and google-chrome or chromium.
Build and install are those of [qjs-lws](../../README.md); `cmake --install`
puts `chat-bridge` in `bin/`. The bridge starts a browser of its own at first
use (profile `~/.chat-bridge-profile`): log in to the sites in it once.

    qjsm chat-bridge.js serve              # OpenAI-style server on 127.0.0.1:8089
    qjsm chat-bridge.js --id NAME send "prompt"      # type, submit, print the reply
    qjsm chat-bridge.js check [site...]    # selector self-test of the running bridge

`http://127.0.0.1:8089/ui` shows what the running bridge is doing: client requests, CDP connections, browser
tabs, conversations and sites ([doc/INSPECT.md](doc/INSPECT.md)).

All commands and options: [doc/USAGE.md](doc/USAGE.md).

The **model name selects the site**: a site name (`deepseek`, `qwen`, ...),
`site/model`, or `auto` (see [Routing](doc/SPEC.md#routing-auto-and-autoaxis)). Any other
name is a 404 `model_not_found`.

A site can name a default model (`pick.default`, decided 2026-12-28): the plain
site name then picks it in the page for every new chat, and the request fails if
the menu does not list it, so that a weaker model never answers unnoticed. Qwen
uses `Qwen3.8-Max` (the page itself starts with Qwen3.7-Plus); another one is
`qwen/NAME`.

## How it fits together

    main() -> serve -> completions() -> Bridge.acquire() -> Chat (one tab)
      planPrompt() -> Chat.newChat()/openChat() -> Chat.ask() -> CDP -> the page
      reply text -> extractCalls() -> JSON or SSE answer

- State: [`chat-bridge.js`](chat-bridge.js) holds it. `Bridge` owns the tab pool
  and `Stats` (saved to `~/.cache/chat-bridge/state.json`), each `Chat` the
  history its tab holds; chat records are in `~/.cache/chat-bridge/chats.json`.
- What differs per site is the `SITES` table (selectors), not code.
- No file-level state and no I/O: [`history.js`](history.js),
  [`chat-name.js`](chat-name.js) (`newId` uses `Math.random`),
  [`watch.js`](watch.js) (changes the journal passed to it).

## Where things are

| Part | Start at |
|---|---|
| command line, HTTP routes | [`chat-bridge.js`](chat-bridge.js) `main()` |
| a chat completion | [`chat-bridge.js`](chat-bridge.js) `completions()` |
| site table and selectors | [`sites.js`](sites.js) `SITES` |
| typing and reading a reply | [`chat-bridge.js`](chat-bridge.js) `Chat.#ask()`, `Chat.#reply()` |
| tabs, routing, limits | [`chat-bridge.js`](chat-bridge.js) `Bridge` |
| tool call parsing | [`tool-calls.js`](tool-calls.js) `extractCalls()` |
| sidebar: rename, delete, pin | [`chats.js`](chats.js) `Chats` |
| the web inspector (`/ui`) | [`inspect.js`](inspect.js) `inspectRoute()`, [`inspect-page.js`](inspect-page.js), [`clients.js`](clients.js) |
| the bridge's browser | [`browser.js`](browser.js) `ownBrowser()`, [`browsers.js`](browsers.js) `Browser` |
| several logins | [`logins.js`](logins.js) `Logins.rotate()` |
| tests against a fake site | [`test/run.sh`](test/run.sh), [`test/bind.sh`](test/bind.sh) |

## Source layout

[`INDEX.md`](INDEX.md) says which files to read for a task.

| | |
|---|---|
| [`doc/HACKING.md`](doc/HACKING.md) | primer for working on the code, with a map of the source and testing |
| [`doc/USAGE.md`](doc/USAGE.md) | commands, options, the browser, install |
| [`doc/DESIGN.md`](doc/DESIGN.md) | design decisions: context, tools, chats, errors, billing |
| [`doc/SPEC.md`](doc/SPEC.md) | HTTP endpoints, tool formats, attachments, routing, site table |
| [`doc/PROVIDERS.md`](doc/PROVIDERS.md) | what each site can do, quirks, billing |
| [`doc/HARNESS.md`](doc/HARNESS.md) | how ollama-repl reads the bridge like a gateway |
| [`doc/INSPECT.md`](doc/INSPECT.md) | the web inspector |
| [`doc/PLANNER.md`](doc/PLANNER.md) | the contract of the phalanx web planner |
| [`doc/DEEPSEEK-TOOLCALL.md`](doc/DEEPSEEK-TOOLCALL.md) | DeepSeek's tool-call markup |
| [TODO.md](TODO.md), [BUGS](BUGS), [ChangeLog](ChangeLog) | open work, known bugs, history |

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

## Licence

As [qjs-lws](../../README.md).
