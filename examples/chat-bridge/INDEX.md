# chat-bridge index (read this first; paths relative to examples/chat-bridge/)

Jump targets in chat-bridge.js, sites.js, store.js, chat.js, cdp.js and errors.js (grep the name, do not read the whole file):
- site table, selectors: sites.js `SITES`, `ACTIVE`
- model name to site: sites.js `resolveModel()`
- error codes, refusals: errors.js `const ERRORS`, `class SiteRefusal`, `failure()`
- DevTools connection: cdp.js `class CDP`
- one tab, chat.js (new chat, model pick, upload, send, read reply): `class Chat`, `pickUi()`, `attach()`, `#ask()`, `#reply()`, `discard()`
- tool preamble: tool-calls.js `toolPreamble()`; the prompt: history.js `planPrompt()`, `newTurn()`
- the chat store: store.js `upsert()`, `loadChats()`, `CHATS_DIR`; the time for cooldowns: clock.js
- chat records, named chats: `recordChat()`, `resolveChat()`, `verifyChat()`
- counters and cooldowns: `class Stats`
- tab pool, routing, /v1/models: `class Bridge`, `route()`, `models()`
- /v1/conversations: `conversations()`
- chat completions: `completions()`
- web inspector (GET /ui, /inspect): inspect.js `inspectRoute()`, inspect-log.js `class LogPanes`, cdp-view.js `cdpEntry()`, `foldRows()`, inspect-page.js `PAGE`, clients.js `class Clients`, cdp.js `CDP.list()`; doc/INSPECT.md
- HTTP routes, commands, options: `main()`, `parseArgs()`

Task -> files:
- add or repair a site: sites.js (`SITES`; z.ai: site-zai.js, test-site-zai.js), doc/SPEC.md "Site table entry", doc/PROVIDERS.md, selftest.js
- tool calls not recognised: tool-calls.js, test-tool-calls.js, doc/DEEPSEEK-TOOLCALL.md
- wrong tab or replay: history.js, test-history.js
- which tab holds which session's chat: tabs.js, test-tabs.js, doc/DESIGN.md "Sessions, chats and tabs"
- one running bridge, send/read/eval through it: instance.js, chat-bridge.js command(), test/instance.sh
- rename, delete, pin chats: chats.js, chat-name.js, test/test-chats.js, test-rename.js (`Chat.rename`)
- watching a chat (conversations API): watch.js, test-watch.js, doc/PLANNER.md
- delete a chat on the site (DELETE /v1/conversations/{id}/chat): chat-delete.js deleteRoute(), chats.js
- learned limits, GET /v1/limits, notices of too fast/too long/human check/model switch: limits.js Limits, test-limits.js, test/bind.sh limits
- which login of a site is signed in, its quota: logins.js Logins, judge(), test-logins.js; doc/PLANNER.md "Logins"
- several logins, a browser profile each (--also-profile): logins.js pick(), Logins.rotate(); browsers.js Browser; doc/PLANNER.md "Rotating logins", test/rotate.sh
- scrolling back through a chat: scrollback.js olderTurns(), settledTurns(), test-scrollback.js
- past turns (GET items) and reading without scrolling: items.js itemsPage(), test-items.js; the one cache of a chat, its identity checks: cache.js syncChat(), readChat(), test-cache.js; what joins it, gaps, backfill: watch.js sync(), placed(), test-watch.js; text and code blocks of a turn, complete: blocks.js blocksOf(), test-blocks.js; doc/PLANNER.md
- attachments: attachments.js, test-attachments.js
- submit and stream latency: chat.js #ask(), #reply(), #watch(), test-latency.js; doc/DESIGN.md "Latency"
- a person's text in the prompt box, set aside for a send and put back: draft.js takeDraft(), putBack(), test-draft.js
- image generation and editing (gemini): images.js imageCommand(), generate(), download(), edit(), waitEdit(), newestVersion(); the OpenAI image API: images-api.js imageApi(), test-images-api.js; the durable store and delete guard: image-store.js keep(), claim(), findRecord(), holdsImages(), test-image-store.js; the operation journal, queries and compositing: image-journal.js begin(), image-query.js queryRoute(), image-composite.js blend(), test-image-journal.js; the usage meters and when they reset: image-quota.js quotaMeter(), test-image-quota.js; doc/IMAGES.md, test-images.js; a tab of its own, in the profile gemini is in: browser.js openTab(), test-browser.js; the images command: image-cli.js parseImages(), imagesCommand(), test-image-cli.js; objects of the editor's Select panel: image-objects.js readObjects(), selectObject(), test-image-objects.js
- the bridge's browser: browser.js (find or start), browsers.js (one driven browser: tabs, CDP; POST /v1/browser browserRoute()), test/browser.sh
- logging: log.js, one line per event, off until --verbose/--log: doc/LOGGING.md
- the client's HTTP traffic in the log: http-log.js httpLogged(), logChunk() (called in chat-bridge.js completions, emit)
- run the tests: test/run.sh (bridge against a fake site), test/bind.sh, test/cli.sh (send/read/eval), test/chats-run.sh; `qjsm test-<name>.js`
- known defects, open work: BUGS, TODO.md

Files:
chat-bridge.js 2361 - CLI, HTTP endpoint, tabs
sites.js 77 - site table, model name to site, test-sites.js
store.js 70 - files of the bridge, chat records, test-store.js
clock.js 12 - the time, --clock
chat.js 604 - one tab: what is typed, read and clicked in the page
cdp.js 90 - DevTools connection over a WebSocket
errors.js 88 - bridge and site failures, their HTTP shape
tool-calls.js 355 - tool preamble; tool calls and file blocks out of reply text
chats.js 287 - sidebar actions of a site
selftest.js 220 - real prompts through a running bridge, per site
watch.js 142 - journal of a watched chat, turns with ids
browser.js 85 - start or reuse the own Chrome
attachments.js 67 - file parts of OpenAI messages
images.js 395 - image tool and image editor of the gemini page, the image commands
images-api.js 335 - /v1/images and the gemini-image chat model
chat-delete.js 51 - delete a chat on its site
limits.js 172 - limits learned per site and the notices that teach them
blocks.js 69 - text and code blocks of a turn
logins.js 194 - the signed-in login of a site, the quota of each, which profile to use
browsers.js 102 - one browser the bridge drives
items.js 49 - the items page from the cache of a chat
cache.js 97 - one cache per chat: bring it up to date, scroll back only to meet it
image-cli.js 135 - the images command, the image API on the command line
image-objects.js 171 - objects of the editor's Select panel
image-store.js 137 - own copies and records of every generated image
image-journal.js 76 - one record per image operation, size and hash of pictures
image-query.js 69 - GET /v1/images: images, versions, operations, files
image-quota.js 140 - gemini usage meters, reset times and what a picture costs
image-composite.js 40 - put an edited region back onto its parent
history.js 75 - does a tab already hold a request
scrollback.js 70 - the older turns of a chat, scrolled into view
chat-name.js 25 - designator of a chat in the sidebar
tabs.js 84 - which tab has which session\'s chat
restart.js 32 - restart in place (restart command)
instance.js 60 - the bridge that already runs: build time, port, requests
clients.js 55 - requests in flight and finished, test-inspect.js
cdp-view.js 100 - the lines of the CDP pane of the inspector, folding of loops, test-inspect.js
inspect-log.js 38 - the events of the inspector panes
inspect.js 97 - inspector snapshot and routes
inspect-page.js 241 - the inspector page
test/inspect.sh - the inspector on a running bridge
test/instance.sh - second serve, older one restarted, commands through it
test/run.sh 82 - main test: bridge, fake site, headless Chrome
test/probe.js 329 - the checks run.sh makes against the bridge
test/bind.sh 550 - named chats, errors, conversations
test/cli.sh 61 - send/read/eval with --id and --url
test/fake-site.html 367 - the fake chat site, behaviour by query flags
test/shape.js 46 - answer fields match a saved gateway
