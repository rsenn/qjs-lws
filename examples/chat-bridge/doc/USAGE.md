# Using chat-bridge

## Usage

    qjsm chat-bridge.js [options] serve            OpenAI-style server
    qjsm chat-bridge.js CHAT send "prompt"         type, submit, print
    qjsm chat-bridge.js CHAT read [N|A-B]          print latest reply, the last N or a range
    qjsm chat-bridge.js CHAT eval "expr"           raw Runtime.evaluate
    qjsm chat-bridge.js list                       list page tabs
    qjsm chat-bridge.js chats [forget [site]]      list (or drop the records of) the bridge's chats
    qjsm chat-bridge.js tabs                       which tab has which session's chat
    qjsm chat-bridge.js check [site...]            selector self-test of the running bridge

`CHAT` is one of `--id NAME` or `--url URL`, see
[Naming the chat](DESIGN.md#naming-the-chat-of-send-read-and-eval-decided-2026-12-28).

| option | default | meaning |
|---|---|---|
| `--id NAME` | | chat for `send`/`read`/`eval`: `cb-xxxxxx`, `conv_` id, chat id, title or session |
| `--url URL` | | chat for `send`/`read`/`eval` by its address |
| `--site NAME` | | the site of `--id`, needed for a chat the bridge has no record of |
| `--profile DIR` | `~/.chat-bridge-profile` | the bridge's own browser, see [The browser](USAGE.md#the-browser); also `CHAT_BRIDGE_PROFILE` |
| `--port N` | 9222 | CDP port of that browser if it has to be started (else the next free one) |
| `--attach` | off | use the browser on `--host`:`--port` as it is |
| `--host H` | 127.0.0.1 | browser CDP host |
| `--listen N` | 8089 | `serve`: HTTP port, 0 = any free port (the startup line prints the real one) |
| `--max N` | 3 | `serve`: chat tabs per site |
| `--allow-paid` | off | `serve`: also use pay-as-you-go sites (`billing: 'metered'`, now openrouter); also `CHAT_BRIDGE_ALLOW_PAID=1` |
| `--new-tabs` | off | always create tabs with `Target.createTarget`; by default blank tabs that are already open are navigated first (see below) |
| `--no-rename` | off | do not rename the chats the bridge creates, see [Naming the chats](DESIGN.md#naming-the-chats-decided-2026-12-05-built-for-deepseek-qwen-gemini-and-kimi) |
| `-j`, `--ndjson` | off | `read`: one `{"role":…,"content":…}` object per line |
| `--verbose` | off | log bodies uncut, and the DevTools traffic; `serve` without `--log` then logs to stderr instead of its default file, see [LOGGING.md](LOGGING.md) |
| `--log FILE` | `serve`: `~/.cache/chat-bridge/bridge.log`, else stderr | append the log lines to FILE; a FILE that cannot be opened fails the start |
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

#### Starting it ahead: POST /v1/browser

(2026-12-31, asked for by the user) Starts the browser before the first request, as a warmup. Body, optional:
`{ "headless": true | false }`. The answer comes once its debugging port answers:
`{ object: "browser", cdp: "127.0.0.1:9222", host, port, pid, version, profile, headless, launched }`, `launched`
false when it already ran.

- `headless` true adds `--headless=new`, false drops any `--headless` of `CHAT_BRIDGE_BROWSER_ARGS`; left out, those
  arguments decide, and a running browser is taken as it is
- a browser that already runs in the other mode is 409 `browser_conflict`, it is never closed for this: its tabs may
  be in use. Close it, then ask again
- a headless browser keeps running and serves the later requests; a site may refuse a headless browser
- with `--attach` the bridge starts no browser: 409 `browser_conflict`
- only the `--profile` browser, not those of `--also-profile`
- a request with an `Origin` header is 403: a web page must not start a browser

#### Starting it from the command line: browser

(2027-01-01, asked for by the user) `chat-bridge browser [--headless]` starts the same browser and returns; it stays
open. No `serve` is needed, and one that runs finds it by its profile. `--headless` asks for `"headless": true`,
without it the mode is left out. `--profile`, `--port` say which one. It prints whether it was started or already
ran, and where its CDP port is; the other mode and `--attach` are errors, as above.

### Several logins

Each login gets a browser profile of its own; in each, sign in to every site you want to use. The bridge uses one
profile per site and moves that site to the next one when its login is used up, then back once the limit resets.

Sign in to each extra profile once, in a browser started **without** a debugging port (Google refuses a sign-in
with "This browser or app may not be secure" in a browser that has one). Then close all its windows: the bridge
starts that profile itself, and cannot use one that is open without the port.

    google-chrome --user-data-dir=$HOME/.chat-bridge-profile-2 https://gemini.google.com/app
    google-chrome --user-data-dir=$HOME/.chat-bridge-profile-3 https://chat.qwen.ai/

Then start the bridge with them, in the order they are to be used:

    chat-bridge serve --also-profile ~/.chat-bridge-profile-2 --also-profile ~/.chat-bridge-profile-3

Image jobs run in the profile gemini is in. To use one profile for a command regardless of that:

    chat-bridge --profile ~/.chat-bridge-profile-2 --port 9224 images quota refresh=1

`GET /v1/limits` shows which profile each site is in. Rules: [PLANNER.md](PLANNER.md), "Rotating logins".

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
`site/model`, or `auto` (see [Routing](SPEC.md#routing-auto-and-autoaxis)). Any other
name is a 404 `model_not_found`.

A site can name a default model (`pick.default`, decided 2026-12-28): the plain
site name then picks it in the page for every new chat, and the request fails if
the menu does not list it, so that a weaker model never answers unnoticed. Qwen
uses `Qwen3.8-Max` (the page itself starts with Qwen3.7-Plus); another one is
`qwen/NAME`.

To run a newly installed version without restarting the parent, run
`chat-bridge restart`: the running `serve` finishes the replies in flight, then
starts again under the same PID and port. `chat-bridge status` shows its PID,
port, build time and pending requests.

## Install

`cmake --install` puts the entry script in `bin/` as `chat-bridge` and its own
files (`tool-calls.js`, `history.js`, `chat-name.js`, `attachments.js`,
`chats.js`, `browser.js`, `watch.js`, `log.js`, `selftest.js`) in
`<prefix>/lib/qjs-lws/chat-bridge/`. At install time (so `--prefix` and
`DESTDIR` are honoured, `cmake/install-example.cmake`) the imports are
rewritten: `../../lib/X` becomes the bare module name `X` from the QuickJS
module dir, `./file.js` of the entry script becomes the absolute path in
`lib/qjs-lws/chat-bridge/`. A new file the bridge imports must be added to the
`install_example(chat-bridge ...)` call in `CMakeLists.txt`.
