# chat-bridge TODO

## Split of chat-bridge.js (planned 2027-01-01, in progress)

Goal: chat-bridge.js (2659 lines) keeps imports, `BUILD` and `main`'s command dispatch, about 150 lines.
Pure moves only: no behaviour change, no renames, no cleanup in the same commit. One commit per numbered item,
in this order (each needs only what earlier ones moved out). Line counts are estimates.

Each commit: `move-function.js --dry`, move, run `test-*.js` and `test/*.sh` against the step 0 baseline, update
INDEX.md and ChangeLog, install, commit, push. CMakeLists.txt globs `*.js`, a new file needs no install rule.

- [x] 0, baseline (all `test-*.js` and `test/*.sh` passed): run all tests before the first move and note what already fails.

Shared foundations first (`ACTIVE`, the chat store and the clock are used everywhere):

- [x] 1, sites.js (new, 75): `SITES`, the $CHAT_BRIDGE_SITES merge, `ACTIVE`, `resolveModel`.
- [x] 2, store.js (new, 60): `CHATS_DIR` and the file names, `replaceFile`, `hash`, `loadChats`, `saveChats`,
  `recordId`, `convId`, `chatKey`, `sameChat`, `upsert`. clock.js (new, 10): `now`, `unixNow`, a `setClock()`
  for `--clock` (an imported `let` cannot be assigned from `main`).

Into existing files:

- [x] 3, tool-calls.js (+85): `exampleCall`, `fileNotes`, `fileReminder`, `toolPreamble`, `TOOL_REMINDER`,
  `holdIndex`.
- [x] 4, history.js (+20): `planPrompt`, `newTurn`. blocks.js (+22): `limiter`, next to `replyCut`. errors.js
  (+8): `refusalResponse`, `badRequest`.
- [x] 5, items.js (+20): `itemsFile`, `loadItems`, `item`, `addItems`. watch.js (+14): `journalFile`,
  `withJournal`.
- [ ] 6, chats.js (+60): `retitle`, `repin`, `withChat`, `adopt`. Live check of rename and delete afterwards;
  replacing `Chat.rename()` by `Chats.rename()` stays a separate item.

New subsystem files:

- [ ] 7, records.js (110): `recordChat`, `refusedTurn`, `isChatUrl`, `chatRef`, `resolveChat`, `chatTarget`,
  `chatAddress`, `sessionName`.
- [ ] 8, verify.js (55): `squash`, `callsKey`, `sameReply`, `settledTurns`, `ownText`, `verifyChat`.
- [ ] 9, stats.js (90): `Stats`, `STATE_FILE`, `monthOf`, `LAT_KEEP`.
- [ ] 10, bridge.js (735): `Bridge`, `BLANK_RE`, `CHECK_PROMPT`, `tabTable`.
- [ ] 11, conversations.js (300): `conversations`, `findConversation`, `listChats`, `listed`, `conversation`,
  `stringMap`, `watch`, `lookAt`, `readHistory`, `syncPage`, `ownTurns`, `failed`.
- [ ] 12, completions.js (565): `completions`, moved whole.
- [ ] 13, commands.js (90): `command`, `messages`, `readRange`, and `main`'s `chats`, `list`, `tabs`, `check`
  branches as functions. cli.js (115): `HELP`, `parseArgs`.
- [ ] 14, server.js (160): `main`'s serve branch (routes, restart, signals); `BUILD` is passed in.
  test/instance.sh patches `path == '/status'` with sed in chat-bridge.js: point it at server.js.

Later, not pure moves, each on its own:

- [ ] split `once` inside completions.js (about 370 lines of closure): headers, recording a turn, the streamed
  and the unstreamed answer, the `auto` routing loop.
- [ ] bridge.js stays big: routing and reporting (`route`, `models`, `usage`, `providers`, `forecast`, `check`,
  about 220 lines) could become routing.js with functions that take the bridge.

## grok and chatgpt follow-ups (2027-01-01, not asked for yet)

- [ ] grok: coding task (PROVIDERS.md "How it was tested"), then decide `auto`.
- [ ] grok: attachments, rename and delete menus, model picker (`#model-select-trigger`).
- [ ] chatgpt (now logged in): rename and delete menus, attachments.

## Per-site gaps (2026-12-30, the user: do all four steps)

Rules: live checks only on chats made for the test; never delete or rename a chat of the user. Each site's
result goes into doc/DESIGN.md "What works per site"; commit per finished item. Gemini: no image generation
without asking.

- [ ] 1, no messages (in progress): done: rename and delete of mistral and deepai, table in doc/DESIGN.md,
  stray text in chat.js, kimi's rename (3 of 3). Left: kimi's flaky delete, menus of chatgpt (human check and login by the user) and duck (terms dialog by
  the user), long chat history of mistral, qwen, chatgpt.
- [ ] 2, one message per site and kind: capabilities.vision split into images, files and audio; image selftest
  on qwen, kimi, mistral, chatgpt, deepai, duck and switch on what passes; upload check of deepseek (needs a
  login in the bridge browser). openrouter and freellm stay as they are.
  deepseek: the account is suspended until 2026-12-31 15:38 (site notice), send nothing there before that. Done: the split, images and
  documents of mistral, deepai and kimi, images of kimi. Audio tried with espeak-ng (2026-12-30): mistral, deepai and
  kimi fail it; qwen takes the upload, not yet asked about it (run it with a login that has quota); gemini's page
  said it is not offered in this country, so not run.
- [ ] 3, one throwaway chat per site: delete verified live; duck history (its terms dialog needs the user).
- [ ] 4: quota per login beyond qwen; model choice on other sites; image generation on chatgpt, qwen, mistral.
  Seen 2026-12-30: mistral (free plan) shows no model picker; deepai's other models are locked (paid); kimi has
  one (.current-model, "Instant High"), not opened yet. Rotating logins over browser profiles is built (--also-profile);
  a login reader that names the login exists only for qwen. Not yet run live with real logins. Image generation needs a design in doc/ first.

## Follow-ups not checked live (2026-12-31)

Fixed and tested against mocks that day, not seen on the real site yet.

- [ ] image editing after a profile switch and with a signed-out Gemini: the login error is confirmed live, the
  fallback to the original picture and the login switch are not. Needs the user to sign in to Gemini in the
  bridge's Chrome, and an OK for one picture (quota).
- [ ] a named chat of another login moves to its profile (logins.js `Logins.follow`): the bridge runs one profile.
- [ ] the second rename try (chat.js `rename`): not seen on gemini or deepai (BUGS gemini-first-rename-no-item,
  deepai-auto-rename-lost).
- [ ] two test chats are left on Kimi (cb-c1df89, cb-bcd07f): deleting on kimi is flaky.

## Open threads (2026-12-28)

- [ ] next, after the profile change is committed (2027-01-01, Roman via phalanx-2): grok ran `ls` in its
  own sandbox and searched the web instead of calling the tools. toolPreamble() (and TOOL_REMINDER if useful) in
  tool-calls.js must say the files are reachable only through the listed tools, never through the site's sandbox,
  code interpreter or file search. Check on grok (and chatgpt) if quota allows; reply to phalanx-2.
- [ ] IN PROGRESS: round trip time (2027-01-01, requested by phalanx-2; doc/DESIGN.md "Latency"). chat.js
  and test-latency.js are done. Open: commit, install, measure on live gemini, reply to phalanx-2. Then look
  at an end mark for gemini, whose reply ends only after --idle 2.5 s without a change (it has no `busy`).
- [x] a qwen limit on one model blocks the whole site (2027-01-01): now per model (doc/PLANNER.md "Limits of one
  model"). Not yet seen live.
- [ ] next (2027-01-01, Roman): chats across the three browser profiles (`~/.chat-bridge-profile`, `-2`, `-3`;
  ports 9223-9225). Built: each request goes to the
  profile holding its chat, a chat with no recorded login is looked for in all three, tabs stay per profile. Open:
  (1) `/v1/chats` and `chat="TITLE"` see one browser only; (2) a session with no record is looked up by title in
  the preferred profile only; (3) `~/.chat-bridge-profile` still holds three Chrome profiles with three logins, so
  its tabs change login: keep one account there (the user's action) and sign in to -2 and -3; (4) not run live:
  whether qwen shows another account's chat address as empty or as not found.
- [ ] after it (2027-01-01, Roman via phalanx-2): keep quota and cooldown state per browser profile, each
  profile has its own login. A limit under one profile must not block or count against another. Record the
  decision in doc/PLANNER.md "Rotating logins" before implementing; one design with the per model item above.
- [x] web inspector (2027-01-01, doc/INSPECT.md).
- [x] quota per login of a site (doc/PLANNER.md "Logins", logins.js; 2026-12-30, requested by phalanx). Left:
  probes for other sites than qwen (gemini still goes by `/u/N`), a limit that names one model blocks the whole
  login, the switch is not seen live yet.
- [x] history and replay for the phalanx web planner (doc/PLANNER.md "Blocks and complete", "Reading without
  scrolling"; 2026-12-30, requested by phalanx). Left: qwen's raw markdown is not used (it would list old turns of
  existing journals again).
- [x] one cache per chat, scrolled back only to meet it (cache.js; 2027-01-01, requested by phalanx). Left: not
  seen on a live site; on a site without message keys `reaches_start` is true only for a chat the bridge made or
  after `?scroll=1`, and a regenerated reply in a chat of one exchange gets a gap.
- [x] delete a chat on the site, limits and errors (doc/PLANNER.md sections 2 to 4; 2026-12-30). Left: none of it
  seen on a live site; which sites' menus delete, and their notice texts, need one look each (deletes a chat and
  spends quota: ask the user).
- [x] gemini images (doc/IMAGES.md, images.js, images-api.js, image-store.js; 2026-12-30, for paco-paco):
  generation and whole and region edits with reference images verified live, OpenAI Images API, own store,
  chats with images are never deleted.
- [x] gemini usage meters and reset times (doc/IMAGES.md "Quota and reset times"; 2026-12-30).
- [ ] gemini image cost: one live picture (ask the user first) to see what it moves the meters by and whether
  they move at once; a limit on images per day is a separate, unbuilt question.
- [x] image journal, query API and surgical edits (doc/IMAGES.md "Journal, queries and surgical edits";
  2026-12-30): tested against mocks, compositing checked in the browser on stored pictures. Left: no live
  surgical or composite edit yet (quota, ask the user first); whether the editor can edit an older version
  after undo is unverified, a region edit of it is refused; phalanx commands for list, download and refine
  were requested from the phalanx session.
- [x] Select panel objects: list and refine by object id (doc/IMAGES.md "Objects of the Select panel"; 2026-12-30).
  Left: no live edit by object or composite yet (ask the user first); detection differs run to run; whether it
  costs quota is unknown.
- [x] one running bridge (doc/DESIGN.md "One running bridge"): test/instance.sh.
- [x] chat=new starts a session over (requested by phalanx-y): d5d7609, live.

- [x] restart and status commands (doc/DESIGN.md "Restart and status"): restart.js, test-restart.js. Checked
  2026-12-31: test-restart.js and test/bind.sh pass.
- [ ] split chat-bridge.js: see "Split of chat-bridge.js" at the top.
- [x] tracking by (session, site) (doc/DESIGN.md "Tracking by session and model"): sidebar search by title, taking
  over unused tabs. Verbose logging below no longer waits: the sessions work is committed (b5a21b2).

- [ ] verbose logging in serve mode: default file and the events of LOGGING.md T3-T8 done; CDP traffic done (--verbose only); still open: state traffic. (doc/DESIGN.md "Verbose logging in serve mode"): new log.js, --verbose and
  --log FILE, categories route, tab, chat, send, reply, cdp, state, error; test-log.js and test/bind.sh. Undecided: a separate HTTP protocol dumper (examples/http-dump/).

- [x] sessions, chats and tabs (doc/DESIGN.md "Sessions, chats and tabs"): plain-name titles, one chat per
  session, tab registry, `tabs` and /v1/tabs. Checked 2026-12-31: test/bind.sh passes to the end, both BUGS
  entries are gone. phalanx (session phalanx-y) forbids two agents on the same bridge:MODEL.

## Chat binding for the phalanx web planner (2026-12-25, requested by the session phalanx-x)

Spec: ~/Sources/phalanx/doc/web-planner-design.md; rules as decided here: doc/DESIGN.md "Binding a chat", "Errors".

- [ ] sidebar (see doc/DESIGN.md "What works per site"): rename and pin on chatgpt and mistral, a live run of pin
  (except qwen) and of delete, a live run of kimi, duck and deepai

## Web planner watch, delete, limits (2026-12-26, requested by phalanx-x)

Contract: doc/PLANNER.md. Built: watch, `input_busy`, the own browser, fake page control and `--clock`.

- [ ] in this order: limits and errors, delete (`--clock` moves only cooldowns until the limits are built)
- [ ] try on a live site: watch (also what a person types in another tab than the bridge's), never typing into a
  prompt box that holds text
- [ ] launch the own browser with a real display (tried headless only)

## Open threads (2026-12-10)

Queued 2026-12-27, in this order (the last three are user requests relayed by phalanx-x and phalanx-y):

- [ ] photo/audio/file upload. each file goes to the input whose `accept` takes it, the upload is checked
  (`attached` in SITES) on qwen, gemini, kimi, chatgpt (logged out), duck and deepai; image passes live on
  gemini, kimi, chatgpt, deepai (2026-12-28), duck stops at its consent dialog (BUGS duck-consent-dialog).
  - open: `attached` for deepseek, mistral, openrouter (BUGS attach-unverified); per-kind capabilities; audio
    (no speech synthesizer here); kimi passes the image stage, so `capabilities.vision: true` could be set for it
    (and for chatgpt, deepai), which lets requests with attachments go there.
  - deepseek's `sendFailed` text is from the recorded message, not seen live since (not logged in).
- [ ] housekeeping before a new tab: take over an open unused tab (empty new chat, nothing typed or sent), close
  the other unused ones, keep 1 per provider. Never take or close a tab another bridge process holds: several
  share the Chrome on 9223.

Selftest (`selftest.js`, doc/SPEC.md "Selftest"), open:

- [ ] run it live on every site (`qjsm selftest.js --force`), then set `toolFormat` and `capabilities` of chatgpt,
  duck and deepai from what it reports, and record the result in doc/PROVIDERS.md
- [ ] audio never ran: this machine has no espeak-ng/espeak/flite (the stage skips); try
  `--audio FILE --audio-word WORD` or install one
- a site whose chat keeps one URL (duck, deepai) is judged by the context header only, `/v1/chats` cannot show
  a second chat there
- writing the suggested entries back into the site file is not done (the report prints them)

## Backlog

Open items, roughly by value. Bugs are tracked in `BUGS`. Design: [doc/DESIGN.md](doc/DESIGN.md), spec: [doc/SPEC.md](doc/SPEC.md). Move finished
items into the Done section. "Idea N" is a number in [doc/PROVIDERS.md](doc/PROVIDERS.md).

### 1. Models

- Only qwen has a `pick` (menu, default Qwen3.8-Max, checked live 2026-12-28; the openrouter URL template and the
  duck/deepai menus are unverified), and the model lists are a static `models` field (no picker scraping).
- No `reset` hook is set: deepai can sit in an image-edit mode; model pickers and modes should be reset by
  `newChat()`.
- `site/model` as a whole request is tested on the fake site only.

### 2. Robustness against the sites

- Refusal detection still misses (idea 10): consent/terms dialogs that do not stop the input from emptying,
  captchas, and sites whose limit notice is not text matching `LIMIT_RE` (add per-site patterns when one turns up).
- Use the site's "stop generating" button/state as the finished signal where one exists (`busy`, set for kimi
  and qwen only), also in `check`.
- Replay framing (idea 6): gemini read a replayed transcript (with tool results) as instructions; wrap the
  flattened transcript in a clear "continue, answer the last message only" frame.
- A mid-stream failure cannot move to another site; the ranks of `auto` are static (no live score).
- Tell the model once when a tool call had no usable arguments (needs a retry path in the request handler).

### 3. API completeness

- `response_format: json_object` via an added instruction, `/v1/completions`.
- Attachments: `attached` for deepseek, mistral and openrouter.
- `x-ratelimit-reset` is an estimate, only monthly counters, no `/v1/health` details.

### 4. Context matching

- Tolerate client-side compaction (fuzzy prefix match).

### 5. Operations

- Close leftover bridge tabs after a crash (tag them, e.g. by title or URL fragment, and sweep on start).
- Deleting chats on the sites on the bridge's own, a `--max-chats` budget (idea 12).
- CDP file attachment (`DOM.setFileInputFiles`) for files too big to paste.
- Optional bearer token for `serve`, and an explicit `--bind` for non-loopback use (off by default).
- `$CHAT_BRIDGE_SITES` has no default location such as `~/.config/chat-bridge/sites.json`, and no way to
  override one field of a built-in site.
- Windows: the user sees extra browser windows appearing with their normal Chrome (not Firefox or Brave).
  `Target.createTarget` with `newWindow:false` kept all tabs in one window in an isolated Chrome 156 on Xvfb, so
  the cause is in the user's setup and is not found yet. Suspects: the profile's last-active window is minimised,
  a popup/app/incognito window, or the CDP browser shares a profile with the normal one. Needed: which window
  appears and when (every request, or the first of a site). `--new-tabs` always creates.

### 6. Tests

- `test/run.sh`, `test/bind.sh`, `test/browser.sh` and `test/chats-run.sh` are not in ctest; they need
  google-chrome and `QUICKJS_MODULE_PATH`.
- Unit tests for `planPrompt()` (`heldPrefix()` has `test-history.js`).
- The experiment this is meant to serve: a web chat, driven through the bridge and ollama-repl, regenerates
  `chat-bridge.js` and must pass the same `test/run.sh` probe (rungs: one pure function, a module from the README
  spec, the whole file, then self-healing selectors).

### 7. Verification gaps

- Mistral concurrency (`--max` parallel tabs) and a long streamed reply.
- ChatGPT with a logged-in layout.
- Gemini, Qwen, Duck, DeepAI, OpenRouter: streaming and tool calls (only DeepSeek and Mistral were run through
  all of them).
- `/clear` in ollama-repl against a live site, end to end.

## Done

- harness step 6, cleanup (2026-11-19): the client failover stays for pinned
  sites only (see doc/HARNESS.md step 6, with the contract table); the
  harness no longer probes `/models` itself to detect a bridge. All six steps
  of the plan are done.

- harness step 5, a more capable bridge (2026-11-19): `site/model` with a
  per-site `pick` (URL template or menu clicks), exact site lookup (the
  substring bug is gone), `models` per site in `/v1/models`, `max_tokens` and
  `stop`, text streamed up to a tool call, cancel on client disconnect,
  per-site and per-request `timeout`/`idle`, `check` (`POST /v1/check`, CLI
  `check`, `check` in `/v1/providers`, an `invalid` status after a failed
  check). Tests: probe.js (fakerot next to fake, URL and menu picks, cuts,
  streams with tools, timeouts, a curl that goes away, check on a rotted
  site). `test/run.sh` HOLD=1 leaves the stack up for manual tries.

- harness step 4, routing inside the bridge (2026-11-19): `auto` and
  `auto:smart|fast|reliable|cheap|balanced` (`Bridge.route()`: reliability,
  speed and the static `rank` of a site from doc/PROVIDERS.md), failover to the
  next site on a refusal before any reply text with the transcript replayed
  (`--max-replay`, default 60000), `x-fallback-attempts` and
  `x-fallback-trail`, the gateway's own "All models rate-limited ... Attempt
  trail" error when every site fails, sticky sites per `x-session-id`, `auto`
  entries in `/v1/models`, `"$replace": true` in `$CHAT_BRIDGE_SITES` and
  `"auto": false` per site. Tests: probe.js with two fake sites (alpha,
  omega), run.sh runs the harness's `/route smart`. The harness: `/route` and
  the session id work for a bridge, `--provider bridge` starts on `auto`.
  Not done: a mid-stream failure cannot move to another site, the ranks are
  static (no live score), the client-side failover (lib/failover.js) still
  exists beside it - decide in step 6 which one stays
- harness step 3, the harness reads the bridge (2026-11-19): see
  ollama-repl/TODO.md and its README section "chat-bridge as a backend";
  test/run.sh runs the harness against the fake-site bridge (`/gateway
  providers|limited|usage`, `/model list all`) and checks the limit shows with
  its return time. Not done: strength scores for sites, step 4 routing
- harness step 2, counters and usage endpoints (2026-11-19): `Stats` in
  chat-bridge.js (per site and month: requests, ok, refusals by kind,
  characters, estimated tokens, latency of the last 20, last error, messages
  since the last limit), learned budget and window on a rate_limit refusal,
  `$CHAT_BRIDGE_STATE` persistence including running cooldowns,
  `/v1/usage`, `/v1/providers`, `/v1/quota-forecast`, `/v1/health`, and
  `x-ratelimit-*` headers from the learned budget. test/shape.js compares all
  four answers with saved gateway answers (test/fixtures/freellm-*.json);
  probe.js and run.sh check the counters, the learned quota and that a
  restart keeps the cooldown. Decisions: same shapes plus `source:
  'chat-bridge'` (identity), no shipped table of limits, `Gateway.detect()`
  excludes the bridge until step 3. Not done: `x-ratelimit-reset` is an
  estimate, no per-day or per-window counters (only the month), no
  `/v1/health` details, the harness does not read any of it yet
- harness step 1, model metadata (2026-11-19): `SITES` fields `name`,
  `context`, `capabilities` (tools false for chatgpt, duck, deepai; duck's
  window from its 16000 character limit); `/v1/models` entries with `name`,
  `context_window`, `context_length`, `execution_status`,
  `supported_parameters`, `capabilities` next to the old fields; estimated
  `usage` (chars / 4, `estimated: true`, also in a last SSE chunk); headers
  `x-routed-via`, `x-request-id`, `x-response-ms` on completions and on the
  refusals of a known site; `test/shape.js` against a saved gateway entry
  (`test/fixtures/freellm-model.json`), run by `test/run.sh` with probe checks
  for the new fields. Estimates are flagged, unknown windows stay null,
  `execution_status` comes from the cooldown and billing guard. Not done:
  `x-ratelimit-*`, counters, `/v1/usage`, routing (steps 2 to 6)
- chat creation measures: tool results ignored when matching a tab's history,
  `maxPrompt` per site (duck 16000), chats recorded and listed (`chats`);
  open: deleting chats on the sites, a `--max-chats` budget, CDP file
  attachment (`DOM.setFileInputFiles`) for files too big to paste
- chatgpt (logged in) reply selector `[data-markdown-text-style="assistant-message"]`;
  replies get their code fences back from the `<pre>` elements
- coding task without tools (`ollama-repl --no-tools`, files attached as text,
  reply `File:` blocks): deepai, duck and chatgpt all pass the slugify task

- tool use for chatgpt, duck and deepai tried harder (2026-11-04): worked
  example call in `toolPreamble()` plus an end-of-prompt reminder; duck
  sometimes obeys, deepai and chatgpt still do not (open, see PROVIDERS.md)
- the library and tests no longer rely on the qjs-modules compat-layer
  globals (`setTimeout` etc. imported from `os`); ctest runs them with bare
  `qjs`
- failover step 4: `ollama-repl/lib/handoff.js`. A failover keeps the base
  messages, the last 3 user turns (big tool results clipped to 600 chars) and
  replaces older turns by a summary from `qwen3:4b-instruct` (headings FACTS,
  GOAL, DONE, READ ONLY, NOT DONE YET; a plain digest if ollama is
  unreachable). Options `--handoff-turns`, `--handoff-model`, `--no-handoff`.
  Verified live: 5 turns on deepseek, `/model mistral` (limited), 14 -> 8
  messages, the next model still knew the code word and the language. A first
  prompt without FACTS lost them, and one without DONE/NOT DONE claimed
  unfinished work was finished: the summarizer needs the strict headings
- billing guard (idea 1): `billing` class per site, metered sites refused
  unless `--allow-paid`, Enter only with focus in the prompt box, payment page
  detection; `ollama-repl --allow-paid` passes it on
- tabs the bridge opened are closed only when of no use any more: a site that hit
  its message limit has its tabs retired (an in-flight one on release); used chats
  that can still take a prompt are never closed
- failover step 1: refusal detection in the bridge (rate limit, login redirect,
  prompt not accepted) answered as OpenAI errors 429/401/502 with Retry-After
  (also for streaming, before any chunk), cooldown per site, `available` and
  `resets_at` in `/v1/models`, unsent prompt cleared from the input box.
  Verified live against mistral's real message limit
- `ollama-repl --provider bridge` starts the bridge itself (free port via
  `--listen 0`, address read from its startup line), picks the model by
  rotating through the available ones, stops the bridge on exit; `serve`
  now checks the CDP port up front
- failover step 3: `ollama-repl/lib/failover.js`. Over an endpoint whose models
  are all `owned_by: "chat-bridge"` a rate-limit or login error switches the
  turn to the next model `/models` lists as available and retries it; no
  option. Verified live: started on rate-limited mistral, moved to deepseek
  with a one-line note, the next prompt stayed on deepseek. Until step 4 the
  retry still sends the whole history
- failover step 2: `OpenAIError` (status, code, type, retryAfter, isRateLimit)
  and `OpenAIClient#listModels()` in ollama-repl; `--model list`, `/model list`
  and a `/model NAME` check work for `--provider openai`
- site table: deepseek, qwen, gemini, kimi (www.kimi.ai), chatgpt, duck, deepai, openrouter, mistral verified; venice, aistudio, groq recorded as skipped
- installed to bin/ as chat-bridge by CMakeLists.txt
- Tool call tolerance: `tool-calls.js` (`extractCalls(text, tools)`, tests in
  `test-tool-calls.js`) accepts flat arguments (the keys the schema lists),
  `parameters`/`args`/`input`, string arguments, the OpenAI `function` shape
  and a `tool` name key, and drops a call missing a required argument (the
  `read_file {}` case). Not done: telling the model once that a call had no
  usable arguments.
- Fake-site test: `test/run.sh` (headless Chrome, `test/fake-site.html`, `test/probe.js`) covers models, plain/streamed replies, tool calls, 502/429 refusals and a changed layout; sites can be added with `CHAT_BRIDGE_SITES`.
- serve navigates already open blank tabs first and creates a background tab only when none is left (`--new-tabs`: always create); `dispose()` sends a borrowed tab back to about:blank. Not verified: that created tabs stay in the same window in the user's browser (checked only in an isolated Chrome, see PROVIDERS or the commit).
- Session 2026-11-05 summary: `tool-calls.js` (tolerant tool-call parsing)
  with `test-tool-calls.js`; `$CHAT_BRIDGE_SITES`; `test/` (fake site, probe,
  runner); blank tabs first. ollama-repl was re-checked and is not affected:
  it has its own `lib/text-tool-calls.js` and takes the bridge's structured
  `tool_calls`. Not done from this session: telling the model once when a
  call had no usable arguments (needs a retry path in the request handler).

## Chat management API (chats.js, 2026-12-05)

Built: `chats.js` (list, current, create, select, rename, designate, delete), tested end to end on the fake site
(`test/chats-run.sh`, `test/test-chats.js`); `list()`/`current()` checked read-only on live deepseek, qwen, kimi, gemini.
Open:
- Live check of the menus (rename, delete, confirm dialog) on kimi, gemini, chatgpt, mistral, and of delete on
  deepseek and qwen (rename there is checked), on throwaway chats only (the delete is guarded to designated chats, still never aim it at the user's own).
- Gemini: its "..." menu lives on a conversation-actions button that may need a hover on the row first; unverified.
- `Chat.rename()` in chat-bridge.js duplicates `Chats.rename()`; switch the bridge to the module once the live check
  passes (the module also needs the CDP session of the Chat: `new Chats(chat.cdp, chat.site)`).
- A history longer than the sidebar has rendered is not listed (no scrolling or lazy-load handling yet).
