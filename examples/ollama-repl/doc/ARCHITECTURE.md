# ollama-repl architecture

What an implementor must know to change ollama-repl without breaking it. Every
claim names the source file and the function or class it lives in. Line numbers
(`≈NNNN`) are hints that were true on 2026-11-25; the names are the reference,
use `grep -n` when a line has moved.

Companion documents: `README.md` (user manual, every command and option),
`TODO.md` (open work only), `doc/PLAN.md` (the same work split into coarse tasks with steps and order), `BUGS` (open defects), `doc/HEALTH-EXPERIMENTS.md` (model health data, the fixes made from it and
what is left), `doc/GATEWAY-PROPOSALS.md` (changes wanted in freellmapi),
`reference/`
(QuickJS binding reference given to models that write bindings).

Contents

1. What it is
2. Runtime and process model
3. Layers at a glance
4. Source map (every file)
5. `repl.js` anatomy
6. Startup sequence
7. The life of a prompt (turn lifecycle)
8. Model clients
9. Tools the model can call
10. Failover: what happens when a request fails
11. The gateway subsystem
12. Availability, rating, exploration (choosing models)
13. Standby, takeover, handoff, compaction
14. Proxy and IP handling
15. The terminal UI
16. Commands: how they are wired, how to add one
17. Control socket, peers, delegation
18. Persistence: every file the program writes
19. Self-edit and restart
20. Tests and verification
21. Conventions and invariants
22. Gotchas that have bitten before
23. Glossary

---

## 1. What it is

A Claude-Code-style coding agent in the terminal, written in JavaScript for
`qjsm` (the QuickJS runtime of `qjs-modules`), talking over HTTP/WebSocket
through this repository's own `lws.so` (libwebsockets bindings). One process,
one conversation, one event loop. It drives:

- a local **Ollama** (`lib/clients/ollama-client.js`),
- **Gemini** (`lib/clients/gemini-client.js`),
- any **OpenAI-compatible** endpoint (`lib/clients/openai-client.js`), in practice a
  **freellmapi gateway** (an OpenAI-compatible router over dozens of free
  providers, `~/Sources/freellmapi`) or a **chat-bridge** (`examples/chat-bridge`,
  free chat web sites behind an OpenAI API, started by `lib/gateway/bridge-process.js`).

Most of the code is not the chat loop but the machinery around a *free-tier
gateway*: knowing which of ~600 models can answer now, how good they are,
what limits them, and switching between them without the user noticing.

Entry points: `repl.js` (`main()`), `ctl.js` (`ollama-repl-ctl`, a separate
program that talks to a running session over its control socket).

## 2. Runtime and process model

- **One QuickJS runtime, one thread.** Everything is `async`/`await` on the
  qjsm event loop (`os.setTimeout`, `os.setReadHandler`, lws service ticks).
  There are no workers: `lws.so` keeps class prototypes in statics, a second
  runtime loading it breaks the first (`BUGS` entry `lws-statics-not-multi-runtime`;
  `lib/gateway/exploration.js` header repeats the rule). "Background" work (the
  exploration, the standby probe, gateway refreshes) is just promises that
  interleave with the foreground on the same loop.
- **Event loop and lws.** `lws.so` is built with `USE_EPOLL`: one
  `epoll_readable` read handler per `LWSContext`, `lws_service_fd` called from
  the epoll drain, plus a 250 ms service tick (`lws-context.c`). An epoll
  stall was suspected once and measured not to be the cause of sluggishness
  (see §22); the real costs were JS-side (rating code, `terminal.js` width
  functions).
- **Never block the loop.** Anything that takes more than ~50 ms in a key
  handler or timer makes the TUI feel dead. Shell commands go through
  `lib/run-command.js` (`runCommand`, async, uses `shish -c` when available).
  Synchronous work is only for small files (`std.loadFile`, `writeConfigFile`).

- **Finding a stall (2026-11-25, `lib/lag.js`).** Two instruments, always on, no option.
  `startLagWatch()` is a 100 ms timer that measures how late it fires; a lag of 150 ms or
  more is one `lag` event (`/events lag`, verbose view) and one line of
  `~/.cache/ollama-repl/lag.jsonl` (`at`, `lagMs`, `phase`, the slow sections that ended
  inside the stall). `timed(name, fn)` wraps a synchronous section that may be heavy
  (`getFilteredModels`, `likelyModels`, `statusLines`, `paneLines`, the compute part of
  `loadAvailability`, `reportChanges`, `saveQuota`); a section of 100 ms or more is a `lag`
  event naming it and its duration. The watch says *that* and *when* the loop was
  blocked, the sections say *where*; a stall with no slow section was spent in code that is
  not wrapped yet (add a `timed`) or in a blocking syscall (strace). Cost: ten wake-ups a second.
- **Native modules used**: `lws.so` (via `lib/lws/*` wrappers `fetch`-like
  `httpClient` protocol adapter, `lib/lws/protocols.js`), `terminal` (qjs-modules
  `lib/terminal*`: the facade `terminal` and the parts `terminal/style`, `screen`, `widgets`,
  `scrollview`, `capabilities`, `keys`, `lineeditor`, `core`: `ScrollView`, `Region`,
  `truncate`, `wrap`, `stringWidth`, `ttyWrite`, `windowSize`, `panel`, `meter`, ...), `repl` (qjs-modules readline
  `REPL` base class), `sockets` (`TCPSocket`, `Socket`, `SockAddr`, used for the
  control socket, Tor control port, CDP), `textcode`, `os`, `std`, `fs`.
- **Module path.** `qjsm` finds native modules through `QUICKJS_MODULE_PATH`
  (separator `;` on this build). A path override must list every directory
  needed (`lws.so` lives in `build/<triplet>`), otherwise unrelated tests fail
  with "could not load module filename 'lws.so'".

## 3. Layers at a glance

```
 ctl.js ──────────────► lib/agent/control-socket.js            external controllers (Claude Code, scripts)
                                 │
 ┌───────────────────────────────▼──────────────────────────────────────────┐
 │ repl.js  main()  — wiring, commands, turn loop, hooks, background workers │
 └─┬───────────┬──────────────┬──────────────┬─────────────┬────────────────┘
   │           │              │              │             │
   ▼           ▼              ▼              ▼             ▼
 UI          Turn engine    Model choice   Gateway       Persistence
 tui.js      runToolLoop    availability   freellm.js    persist.js
 chat-repl   chatRound      rating         ip-fix        session-*.js
 look.js     tool-requests  exploration    proxy-probe   config.js
 pager.js    handoff        standby        net-activity  events.js
 net-pane    turn-repair    takeover
 usage-stats failover       diagnose
             provider-fallback
                  │
                  ▼
        clients: openai-client / ollama-client / gemini-client  ──►  lws.so (HTTP)
```

Dependency rule: `lib/**/*.js` never import `repl.js`. State that `lib` modules
need from `repl.js` is injected (`setRater`, `setNamer`, `setSink`, callbacks
passed to `Exploration.run`, the `*Hook` objects below). `repl.js` is the only
place that knows about all subsystems.

## 4. Source map (every file)

### Layout of `lib/` (decided 2026-11-26)

`lib/` has a flat base and seven directories. A file imported by files of several groups is base; a file that
belongs to one area goes into that area's directory (the import graph showed 42 of the 76 files used by `repl.js`
alone, and 12 shared by 5 to 9 files).

| Directory | Holds |
|---|---|
| `lib/` (base, flat) | what every area uses and that knows no area: `config`, `paths`, `match`, `look`, `ansi`, `palette`, `lag`, `events`, `run-command` |
| `lib/clients/` | the model clients and what sits directly on a wire: `ollama-client`, `openai-client`, `gemini-client`, `provider-fallback`, `text-tool-calls`, `trace-chat`, `pricing` |
| `lib/gateway/` | the gateway, availability, rating, exploration, key and probe handling, the proxy and address checks |
| `lib/failover/` | what happens when a request fails or a model is replaced: `failover`, `fallback-trail`, `hop-line`, `standby`, `takeover`, `handoff`, `turn-repair` |
| `lib/tui/` | everything drawn: `tui`, `chat-repl`, `pager`, `markdown`, `rawcolor`, panes, transcript text |
| `lib/project/` | the project's files: file blocks, exchange and references, sent files, the brief, imports, binding context, resources |
| `lib/session/` | what a session keeps and counts: the cache, log, name, store, `persist`, usage and its statistics and baseline |
| `lib/agent/` | the turn's tools and helpers: `tool-requests`, `modes`, `skills`, `delegates`, `harness-error`, `diagnose`, and the control socket with `peer` |

Rules: a new file starts in the directory of the one area that uses it; when a second area imports it, it moves
to the base. Imports between the directories are allowed; a cycle between two directories is a reason to move the
shared part to the base. Tests stay flat in `tests/`. Moves are done with
`move-modules -g -X -m MAP -r .` (tool-registry), never by hand; install rule, `smoke.sh` and `check-names.cjs` find
`lib/` files recursively.

### Entry points

| File | What |
|---|---|
| `repl.js` | The program. ~5500 lines: arg parsing, prompts, the turn engine, all slash commands, all background wiring. §5. |
| `ctl.js` | `ollama-repl-ctl`: `list`, `send`, `watch`, `monitor`, `steer`, `cancel`, `restart` against a session's control socket. |
| `usage-baseline.js` | `qjsm usage-baseline.js [--days N] [--origin URL] [--json]`: the health numbers of `usage.jsonl` (over `lib/session/usage-baseline.js`). |
| `check-names.cjs` | `node --expose-internals check-names.cjs repl.js $(find lib -name '*.js')`: names used but not declared, and doubly declared names (§22). |
| `smoke.sh` | Restart gate and quick check: imports every `lib/**/*.js`, runs a few tests, starts the REPL in a pty and sends 8 commands. §19–20. |

### Model clients (`lib/clients/*-client.js`)

| File | Class | Notes |
|---|---|---|
| `lib/clients/openai-client.js` | `OpenAIClient`, `OpenAIError`, `parseUsage` | The main client. `chat()`/`chatStream()`, per-request metadata `meta` (route, tokens, headers), `onPhase`/`onMeta` hooks, `listModels()`, `abort()`, `extraHeaders`. Reads freellmapi headers `X-Routed-Via`, `X-Fallback-Trail`, `X-Fallback-Detail`, `X-Fallback-Attempts`, `X-Freellm-*` in `#headerMeta`. |
| `lib/clients/ollama-client.js` | `OllamaClient` | `/api/chat` directly on lws; thinking modes (`--think`). |
| `lib/clients/gemini-client.js` | `GeminiClient` | `generateContent`/`streamGenerateContent`. |
| `lib/clients/trace-chat.js` | `traceChat` | Wraps a client's `chat` to watch a call it does not own (used by `NetActivity.wrap` for clients without `onPhase`). |
| `lib/clients/text-tool-calls.js` | `extractTextToolCalls`, `aliasToolCall` | Tool calls a model wrote as text (`qwen2.5-coder` style) turned into structured ones. |

### Turn engine

| File | Exports / role |
|---|---|
| `lib/agent/tool-requests.js` | `TOOLS` (schemas), `executeTool`, `writeCount`, `journalPaths`/`undoJournal`/`resetJournal` (`/undo`), `listFiles`. |
| `lib/agent/modes.js` | `MODES` (`plan auto manual edits`), `needsApproval`, `toolAllowed`, `nextMode`, `PLAN_NOTE`, `describeWrite`. |
| `lib/failover/cause-of-status.js` | `causeOfStatus`, `isTransientCause`: what the HTTP status and error code say about a failure. |
| `lib/failover/continuation.js` | `withContinuation`, `shouldAskAgain`, `isCutConnection`, `CONTINUE_PROMPT`: a reply cut off mid-stream continues. |
| `lib/tui/choose-dialog.js` | `dialogKey`, `visibleOptions`, `scrollWindow`, `pickAnswer`: the key handling of `ChatREPL#choose()` without the terminal. |
| `lib/failover/turn-repair.js` | `repairTurn(messages, turnMsg, {sideEffects, reason})`: what to keep of a failed turn. |
| `lib/failover/handoff.js` | `buildHandoff`, `summarize`, `digest`, `splitTurns`, `clipToolResults`, `buildKnowledge`, `HANDOFF_MODEL`: compacted conversation for a model switch or `/compact`. |
| `lib/failover/failover.js` | `Failover`, `failoverNote`, `skipNote`: client-side failover for a **pinned chat-bridge site** only. |
| `lib/clients/provider-fallback.js` | `ProviderFallback`, `classify`, `isGone`, `shortReason`, `resetMs`: the cool-down of a limit follows Retry-After or "Soonest cooldown reset ~3m" (30 s to 60 min, 5 min without a time); when the *endpoint* refuses (401/403, outage), cool the route down and go to the next provider, finally local Ollama. |
| `lib/failover/fallback-trail.js` | `parseTrail`, `spentModels`, `trailText`, `TRAIL_SKIP_MS`: reads the gateway's `X-Fallback-Trail` (the hops that ran out before an answer). |
| `lib/gateway/skips.js` | `releaseRecovered`: a self-set skip ends early when a fresh availability says the model is usable again. |
| `lib/gateway/routing-health.js` | `routingHealth`: the one-line "gateway running dry" status. |
| `lib/gateway/latency.js` | `recordLatency`, `isDegraded`, `latencyReport`. |

### Model choice (gateway intelligence)

| File | Exports / role |
|---|---|
| `lib/gateway/availability.js` | `loadAvailability`, `reportChanges`, `noteIpChange`, `limitsText`, `limitedText`, `kindsText`, `backText`, `backShort`, `untilText`, `spanText`, `recordLocalFailure`, learned cooldowns (`saveCooldowns`/`loadCooldowns`), `groupId`. §12. |
| `lib/gateway/rating.js` | `Ratings` (state), `score`, `setRater`/`rateOf`, `setProviderRater`/`rateProvider`, `sortByRating`, `ratingCell`. §12. |
| `lib/gateway/exploration.js` | `Exploration` (cache + worker), `probeUsable` (tier 0/1), `isTransientProbe`, `probeCells`, `probeBrief`, `deepText`. §12. |
| `lib/gateway/probe-context.js` | `buildProbe`, `grade`, `deepBudget`, `plainQuestion`, `NEEDLES`: the synthetic compacted context of the deep probe. |
| `lib/agent/diagnose.js` | `diagnose`, `causeOfError`, `parseTrail`: why a probe failed. |
| `lib/failover/standby.js` | `pickNext`, `probeModel`, `isTransient`: the next model, one small pinned probe. |
| `lib/failover/takeover.js` | `betterReason`, `stepText`: when a probed model deserves to take over a running task. |
| `lib/gateway/model-status.js` | `modelStatusTable`: rows of `/model health`. |
| `lib/gateway/key-models.js` | `loadKeyData`, `parseKeyScope`, `modelsOfKeys`: `/model key:ID,...` restriction. |
| `lib/agent/delegates.js` | `Delegates`, `KINDS`, `discoverGateway`, `DELEGATE_NOTES`: which weaker sub-agent model did well for which job kind (`delegates.json`). |

### Gateway and network

| File | Exports / role |
|---|---|
| `lib/gateway/freellm.js` | `Gateway` (§11), `keyCells`, `FREELLM_URL`. |
| `lib/gateway/gateway-report.js` | `gatewayReport`, `reportText`: `/gateway status`. |
| `lib/gateway/proxy-probe.js` | `proxySettings`, `setProxyEnabled`, `proxied`, `measure`, `exitIp`, `newExit` (Tor `NEWNYM`), `PROBE_URL`, `EXIT_IP_URL`. |
| `lib/gateway/ip-check.js` | `externalIp`, `parseIp`, `isPublicIp`, `IP_HOSTS`. |
| `lib/gateway/ip-fix.js` | `ipCandidates`, `routedKeys`, `routedAll`, `setKeyProxy`, `clearCooldowns`, `ipProxyTargets`, `ipLimitedPlatforms`, `ANON_PROXY`. §14. |
| `lib/session/usage-baseline.js` | `baseline`, `baselineText`, `errorClass`: the numbers of usage.jsonl (turns, failure runs, per platform); run by `usage-baseline.js`. |
| `lib/agent/harness-error.js` | `isHarnessError`: an error of our own code, not rated against a model, classed apart by the baseline. |
| `lib/gateway/cdp-token.js` | `dashboardTokenFromBrowser`: reads the dashboard session token over Chrome DevTools Protocol. |
| `lib/gateway/bridge-process.js` | `startBridge`, `pickModel`: `--provider bridge`. |
| `lib/tui/net-activity.js` | `NetActivity`: in-flight HTTP requests with phases (feeds the net pane). |
| `lib/project/resources.js` | `ownSockets`, `processInfo`, `PORT_NAMES`: this process's sockets: lws connections from `LWSContext.sockets()` (local, peer, protocol, buffered bytes) joined by local+peer address with `ss` for the kernel counters, unix sockets and state; `joinLws`. |

### Terminal UI

| File | Exports / role |
|---|---|
| `lib/tui/tui.js` | `Tui`: layout, history with kinds, panels, split pane, status/input rows. §15. |
| `lib/tui/chat-repl.js` | `ChatREPL extends REPL`: line editor, queue, dialogs (`choose`, `confirm`, `ask`), pager host, shortcut keys. §15. |
| `lib/tui/pager.js` | `Pager`: full-screen scrolling view, optionally a selectable list with column filters. |
| `lib/palette.js` | Every colour of the TUI as a `#rrggbb` string (`STOPS`, `ACCENT`, `REPLY`, `TOOL_COLORS`, the raw-content colours, ...); `look.js` and `rawcolor.js` take their colours from here. |
| `lib/look.js` | `note`, `card`, `banner`, `quotaCell`, `pctCell`, `toolLine`, `toolResult`, `highlight`, ...; `panel`, `meter`, `gradientRule`, `sideBySide`, `shortPath` are thin wrappers over `terminal/widgets` that pass the palette. |
| `lib/tui/context-view.js` | `/context` and `/log` helpers: `messageText`, `messageSelection`, `summarizeMessages`, `summarizeToolCalls`, `parseContextArgs`. |
| `lib/gateway/key-events.js` | `reportKeys`: a key that went unhealthy or healthy again, from any look at the key list (availability load, `/gateway keys`), said once. |
| `lib/failover/hop-line.js` | `hopLine`: the one transcript line of an automatic model switch (§10). |
| `lib/tui/ip-pane.js` | `ipGroups`, `ipChangeParts`, `ipChangePanel`: the old/new exit address pane with the models that could work again (§14). |
| `lib/ansi.js` | `piped` (stdout is not a tty), `red`, `yellow`, ... |
| `lib/session/usage-stats.js` | `UsageStats` (session ledger), `fitTable`, `formatTable`, `fmtNum`, `fmtMs`, `routeLine`, `routeName`, `formatMeta`. |
| `lib/clients/pricing.js` | `PRICES`, `priceOf`, `estimateCost`, `fmtUsd` (cost estimate for endpoints that report none). |
| `lib/tui/net-pane.js` | `netPaneLines`, `hopsOf`, `kindOf`, `TYPES`, `annotateRates`: the `/split net` pane. |
| `lib/events.js` | `emit`, `setSink`, `setNamer`, `eventLine`, `eventsText`, `recent`: the background event channel. |
| `lib/tui/markdown.js` | `MarkdownStream`, `highlight`, `inline`: markdown for the terminal, one line at a time. |
| `lib/tui/rawcolor.js` | colouring of the raw content the verbose view shows. |
| `lib/tui/quips.js`, `lib/session/session-name.js` | spinner words, funny session names. |

### Files, sessions, config

| File | Role |
|---|---|
| `lib/session/session-cache.js` | `cacheDir`, `sessionKey`, `sessionDir`, `sessionFile`, `loadSessionState`/`saveSessionState`, `debugLogPath`. |
| `lib/session/session-store.js` | `SessionStore`: `session.json` (messages, baseline, queue). |
| `lib/session/session-log.js` | `SessionLog`: plain-text transcript. |
| `lib/config.js` | `SETTINGS`, `globalSettings`, `setSetting`, `loadEnvFile`, `userSystemPrompt`, `writeConfigFile` (atomic write). |
| `lib/session/persist.js` | `appendUsage`, `readUsage`, `saveQuota`, `loadQuota`, `flushPersist`, `trimLogs`. |
| `lib/project/file-refs.js`, `lib/project/file-blocks.js`, `lib/project/file-exchange.js`, `lib/project/sent-files.js` | File names/globs in a prompt are attached; `File: path` blocks in a reply are written; diffs of what was exchanged. |
| `lib/project/project-brief.js`, `lib/project/reference-files.js`, `lib/project/binding-context.js`, `lib/project/imports.js` | Project scan, reference docs for QuickJS projects. |
| `lib/agent/skills.js` | `/skill`: instruction files loaded into the conversation. |
| `lib/match.js`, `lib/paths.js` | Glob matching, `~` expansion. |
| `lib/run-command.js` | `runCommand`. |
| `lib/agent/control-socket.js`, `lib/agent/peer.js` | §17. |

## 5. `repl.js` anatomy

One file, in this order (use the names to navigate):

1. **Imports and constants** (≈1–200): `USAGE` (the `--help` text, every option
   documented here is the source of truth), `parseArgs(argv)` (≈208).
2. **System prompts** (≈300–440): `NOTOOLS_PROMPT`, `BRIDGE_PROMPT`,
   `BUILTIN_SYSTEM_PROMPT`, `SYSTEM_PROMPT` (replaced by `~/.config/ollama-repl/system.md`),
   `QJS_NOTES`, `NUDGE`, `asksForChange`, `omitToolsFor`.
3. **Prompt helpers**: `attachFiles`, `applyFileBlocks`, `resolveDir`.
4. **Spinner and phase** (≈500–650): `startSpinner`, `tuiSpinner`, `setPhase`,
   `phaseText`. `phase` feeds the status pane and the control socket.
5. **Module-level hooks and state** (≈650–700): `failoverHook`, `autoSkipHook`,
   `control`, `tui`, `ui.verbose`, `approveWrite`, `approveSelf`, `compactHook`,
   `handoffHook`, `ctxWindowNow`. They are assigned inside `main()` and read by
   `chatRound`/`runToolLoop` (which are module-level functions, not closures).
6. **Network and panels**: `watchNet`, `paneLines`, `statusPane` (the split
   pane), `showPanel`/`keepPanel`/`livePanel` (panels in the transcript,
   `livePanel` can be updated later), `setVerbose`, `inKind`.
7. **The turn engine** (≈980–1320): `providerFallback`, `waitUntil`,
   `backoff`, `chatRound`, `chatRoundOnce`, `elideOldToolResults`.
8. **Harness self-management** (≈1330–1590): `initHarness`, `snapshotHarness`,
   `purgeSnapshots`, `editsHarness`, `SELF_NOTES`, `prepareRestart`, `restartHook`.
9. **Delegation**: `spawnAgent` (≈1591), `delegateCandidates`, `delegateKey`.
10. **`runToolLoop`** (≈1719): the tool-calling loop. `gatherProjectContext`.
11. **Help and completion**: `HELP_TEXT`, `HELP_SECTIONS`, `REPORT_COMMANDS`,
    `TIPS`, `completeArgs` (Tab completion of slash-command arguments).
12. **Model-list state and helpers** (≈2090–2540): `modelStrength`, `tierOf`,
    `strengthColor`, `availability`, `gatewayRef`, `keyScope`, `modelScope`,
    `inKeyScope`, `exploration`, `ratings`, `modelInfo`, `ratingInputs`,
    `ratingOf` (+ `rateCache`), `getFilteredModels`, `resolveModel`,
    `skipModel`/`unskipModels`, `compactTable`, `showModelList`.
13. **`statusLines`** (≈2736): the three status rows of the TUI.
14. **`main()`** (≈2788–5530): everything stateful; §6. Inner functions (all
    closures over `opts`, `messages`, `client`, `gateway`, `stats`, `repl`, `tui`):

| Inner function | Role |
|---|---|
| `refreshStandby`, `standbyHook` | the warm standby model |
| `exploreEvent`, `explored`, `refreshExplored`, `diagnoseModel`, `deepFor`, `makeExploreClient` | exploration wiring |
| `showLikelyRoutes` | the startup panel of rated, probed routes |
| `autoProxy`, `recheckAfterIpChange`, `watchPace`, `fixKeyless`, `keylessProxy`, `loadProxy` | proxy and pace-time/IP events |
| `keyScopeCommand` | `/model key:...` |
| `considerTakeover`, `takeoverHook` | a better model takes the running task |
| `setMode`, `approve`, `confirmRun`, `askUser`, `forEach` | permissions and the `for_each` tool |
| `autoSkipHook` | automatic `/model skip` when the gateway is out of models |
| `gatewayView`, `backgroundReport`, `reportLine` | `/gateway ...` in the background |
| **`runLine`** (≈3943) | **the command and prompt dispatcher**: every slash command, `!cmd`, `/js`, and finally a plain prompt |
| `refreshGit` | the git split pane |
| `compactHook`, `handoffHook` | compaction and failover handoff |
| `restartHook` | `/restart` (§19) |
| `startControl` | the control socket (§17) |

## 6. Startup sequence

`main()` in order:

1. `parseArgs`, session name (`funnyName`), `initHarness(root)` + `snapshotHarness()` (§19).
2. `--provider bridge`: `startBridge` → looks like `openai` from here on.
3. Build `client` (`GeminiClient` / `OpenAIClient` / `OllamaClient`), `stats = new UsageStats()`,
   wire `client.onPhase` and `client.onMeta` (**every request's metadata lands
   in `onMeta`**: `stats.add`, `appendUsage`, `ratings.recordResult`, standby refresh,
   quota refresh, status redraw).
4. `ProviderFallback` hook (`providerHook`) with the local Ollama candidate.
5. If provider is `openai`: `gateway = new Gateway(client)`, `ratings`, `trimLogs()`,
   `loadCooldowns()`, `exploration` (cached results show at once), `gateway.detect()`;
   a bridge gets availability and optional standby; a real gateway gets
   `gateway.login(...)` (dashboard token, §11), `loadProxy(true)`, `gateway.refresh(true)`.
6. Session: `SessionStore.load()`, `--resume FILE` state, `messages` array.
7. TUI: `new Tui({status: statusLines...})`, `tui.start()`; banner.
8. Project scan (`gatherProjectContext`) as the first two messages unless resumed/failsafe/bridge.
9. "✔ ready"; `showLikelyRoutes()` (gateway) in the background; `setTimeout(autoProxy, 4000)`.
10. `repl = new ChatREPL(model, reportLine, root, abort, historyFile)`, hooks
    (`onImmediate`, `immediate`, `onToggleVerbose`, `onCycleMode`), `Failover`
    for a bridge, control socket if `--listen`.
11. `await repl.run()` — the readline loop; each submitted line reaches
    `runLine` through `ChatREPL#run`.

## 7. The life of a prompt

**Interrupting (decided 2026-11-26).** A lone Esc while the harness works aborts the step that is running (the request,
a wait, a tool) and the loop around it decides what comes next; a `/each` or `for_each` batch goes on with the next
item. **Esc three times within 2 seconds stops the whole turn**: `stopRequested` is set, the running step is aborted, the
prompt queue is cleared, and every loop looks at the flag and ends (the tool rounds of `runToolLoop`, the retries and
waits of `chatRound`, the items of a batch and the retry of an item, the turns of a sub-agent); the turn says
"stopped" instead of printing an error, and keeps its finished rounds as any interrupted turn does. The flag is cleared
when the next turn starts and when this one ends. Slash commands that only show something do not touch it.

```
user line ─► ChatREPL.handleCmd ─► (busy? queue / immediate command / steer)
          ─► ChatREPL#run ─► onLine = reportLine ─► runLine(line)
```

`runLine` (inside `main()`):
1. Slash commands are matched by prefix in a long `if` chain (`/model`,
   `/gateway`, `/split`, ...). They print and `return`.
2. `!cmd` runs a shell command and feeds the output to the model as a tool result.
3. A plain prompt: `attachFiles` (file names/globs → file blocks via `lib/project/file-refs.js`),
   optional binding context, plan-mode and "for_each" hints, then
   `messages.push({role:'user', content, request})` and **`runToolLoop`**.
4. After the loop: `applyFileBlocks(reply)` (writes `File: path` blocks),
   `saveSession()`, git pane refresh.
5. On an exception: `repairTurn` (keep finished tool rounds if files changed or
   commands ran, else drop the whole turn), error line, `saveSession()`.

**`runToolLoop`** (`repl.js`): per round
1. `takeoverHook.hold(messages)` (a takeover candidate may pause this model),
   `compactHook(messages)` (compaction at `--compact-at` % of the window),
   `elideOldToolResults(messages, window)`.
2. **`chatRound`** → one model request (§10 for what wraps it).
3. Text-written tool calls are converted (`extractTextToolCalls`).
4. Assistant message pushed; if no tool calls: the **nudge** (the model was asked
   to change something, wrote prose instead — up to `MAX_NUDGES`=2 re-prompts, see
   "Loop control" below for when it fires) or return.
5. Each tool call: loop guard (`seenCalls`, `toolCache`, `MAX_REPEAT_ROUNDS`),
   approval by mode (`needsApproval`, `confirmRun`, `approveWrite`, `approveSelf`),
   `executeTool(...)`, result pushed as a `tool` message. Final round
   (`maxRounds` or repeats) is sent with `toolChoice: 'none'`.

**Loop control** (`lib/agent/loop-control.js`, pure functions with `tests/test-loop-control.js`).
Two rules decide when the loop must not go on. Both are decisions, not tuning knobs: change the
rule here first.

- *The nudge fires only for an imperative request.* A request is a question when each of its
  sentences is one: it ends with `?` or starts with how/why/what/which/where/when/who/is/are/
  does/do/did/should, and is not a polite order (`can you ...`, `please ...`). `Why does X fail?
  Fix it.` is imperative (one sentence is). A question is never nudged: the verbs of
  `CHANGE_REQUEST` (`add`, `update`, `fix`, ...) appear in questions too, and "You have not
  changed anything yet" after a complete answer made the model start over. A reply that ends
  with `?` is a clarifying question to the user and is not nudged either. The other conditions
  stay: no write yet, not plan mode, not the final round, at most `MAX_NUDGES`.
- *The progress stop.* A round is **stale** when it wrote nothing successfully and fewer than
  20% of its non-blank result lines (trimmed) are new in this turn; a repeated call (cached or
  skipped) counts as no new lines. A result with no line counts as the one line `(empty)`, so the
  first empty search result is news and the second is not. A successful write resets the count.
  After `--max-stale N` stale rounds in a row (default 4, 0 = off) the next round is the final
  one, as for `--max-rounds`: tools withdrawn (`toolChoice: 'none'`), the model answers from
  what it has. The stop is announced (see the next rule). This also catches a model that rereads the same file in ranges after the
  answer is known; reading ever new material is only bounded by `--max-rounds`.
- *A covered read is a repeat.* A `read_file` with `start` and/or `end` whose lines all lie inside
  an earlier `read_file` of the same path in this turn (a whole file that was not truncated, or a
  range) is a repeat for `MAX_REPEAT_ROUNDS`, so two rounds of rereads end the loop instead of
  four stale ones. The tool still runs and the model gets the real result (a cached slice would be
  wrong after an elided result, a truncated read or an edit); only the counting changes, and the
  harness prints `read_file overlaps an earlier read - counted as a repeat`. A write or a command
  forgets all earlier reads, as it does for exact repeats. A partial overlap is not a repeat (it
  brings new lines), a read of the whole file is only an exact repeat, and `grep` and
  `list_directory` have no fuzzy rule: a reworded pattern or a subdirectory can bring new lines and
  nobody saw those loop yet.
- *Every stop by the harness says why.* One line, printed before the request that ends the loop
  and emitted as a `loop` event (`warn`): `stopped: <why> - tools withdrawn, the model answers from
  what it has; say "continue" to go on`, with `, or raise --max-rounds` after the round limit.
  `<why>` is the same calls repeated for N rounds, no new information for N rounds, or the round
  limit (N) reached (in that order when several hold). The nudge limit is announced when it is
  hit: `stopped: no change after N nudges, the model answered in prose`. The token budget and a
  stop by the user already had their own lines. A call the model wrote as text on the withdrawn
  round gets a second line, `the model's next call (...) was not run`.
- *The `for_each` item retry.* An item whose loop wrote nothing is run again once in a fresh
  conversation only when the first run hit a tool error (a tool result starting with `error`;
  `(declined` is the user's choice and is not one). A run without error that wrote nothing
  was a complete answer or a refusal in prose, and a second identical request gets the same
  answer at the same cost: the item is reported `(no change made)` and the batch goes on.
  The retry is also skipped when the user stopped the batch.
- Not changed: `MAX_REPEAT_ROUNDS` (exact repeats), `maxRounds`.

**`chatRoundOnce`** is one request: spinner, verbose panels (`showPanel`),
`client.chat`/`chatStream`, streamed text through `MarkdownStream`, reasoning
as a live panel, first-token timeout (`--first-token-timeout`), `control.activity(...)`
events, the closing "cogitated" line with `routeLine(meta)`.

**Tool call line (compact view).** Outside the verbose view every tool call is
one line in the transcript, no panel: `● name  key=value ...`, the name in its
tool colour, the arguments dim grey, cut to the screen width with `…`
(`toolCallLine` in `lib/look.js`, written with `inKind(2, ...)` so Ctrl-O
swaps it for the ⚙ panel and back). The result is not shown there; the panel
(verbose) has it.

State shared across rounds: `messages` (the one conversation array; mutated in
place; callers snapshot `messages.length` to roll back), `writeCount`
(`tool-requests.js`, counts file writes), `shownMessages` (WeakMap: what the
verbose panel already printed).

## 8. Model clients

Common surface (all three clients): `chat(messages, {tools, toolChoice, ...})`
→ `{content, toolCalls?, reasoning?, meta}`; `chatStream`; `abort()`; `destroy()`;
`model` (mutable); `listModels()` (OpenAI only). `OpenAIClient` additionally:

- `extraHeaders` (`x-session-id` for sticky routing, `x-freellm-task-type: code`),
- `onPhase(name, meta)` (`waiting`, `streaming`, `idle`, ...), `onMeta(meta)`,
- `meta` fields: `requested`, `routedVia` (`platform/model`), `platform`,
  `status`, `ttfbMs`, `firstTokenMs`, `ms`, `usage` (prompt/completion/reasoning/cached),
  `trail`/`detail`/`fallbacks` (the gateway's failed hops), `rateLimit`,
  `headers` (all `x-*`), `error`, `proxied` (set by `main`),
- errors: `OpenAIError` with `status`, `detail`, `headers`, `body`, `code` (`'timeout'`).

**The shared message format** (callers build it once; each client converts it natively to its wire shape):

```js
{ role: 'system' | 'user' | 'assistant', content: string }                       // plain turn
{ role: 'assistant', content?: string, toolCalls: [{ id, name, args }] }          // the model asks for calls
{ role: 'tool', name: string, content: string | object, toolCallId?: string }      // the app's result
```

`chat()`/`chatStream()` take `tools: [{ name, description, parameters }]` (`parameters` a JSON Schema object)
and `toolChoice: 'auto' | 'any' | 'none'` (Gemini and OpenAI honour it, Ollama ignores it), and return
`{ content, toolCalls?, reasoning?, meta? }`; `toolCalls` is present only when the model asked for a call.
`toolCalls[].id` is made up by the client (`name#index`) as a local handle: no provider has a call id on
the wire, so two parallel calls of the same tool name in one turn cannot be told apart by the provider.
Per wire: Gemini has roles `user`/`model` only (a result is a `user` turn with a `functionResponse` part whose
`response` must be an object, so a string becomes `{ result }`; Gemini 3 attaches an opaque `thoughtSignature`
to a `functionCall` part that must be echoed back or the API answers HTTP 400, so keep the `toolCalls` objects
as returned); Ollama has a real `tool` role (`tool_name`, string content, `arguments` not `args`); OpenAI uses
`tool_calls[].function.arguments` (a JSON string) and `tool_call_id`. Tool calls arrive whole, never token by
token, so `onToken` fires for text only. Not covered: multimodal parts (images, audio, PDFs).

**Cost estimate (`lib/clients/pricing.js`).** Endpoints that report no cost (Cerebras sends only
rate-limit headers) get an estimate: a static table `PRICES[provider][model] = [input, output]`
in USD per million tokens, applied to the reply's `usage.prompt`/`usage.completion`. Rules:
the key is `--provider`'s name (`opts.label`, e.g. `cerebras`), not the host; a cost the
endpoint reports itself (`usage.cost`) always wins; the estimate lives in `meta.costEst`
and is shown with a `~` (`/last`, `/usage`), never mixed silently with reported costs;
an unlisted model has no estimate (nothing is guessed); cached tokens are billed as normal
prompt tokens (the table has no cache rate). The Cerebras rows come from its public
`https://api.cerebras.ai/public/v1/models` (no key; `pricing.prompt`/`pricing.completion`
per token), read 2026-11-26; refresh the table from that URL when a price looks stale.

Clients for side work are separate instances pinned to one model:
`makeClient(model)` (standby probes), `makeExploreClient(id)` (exploration, headers
`<session>-explore`), both wrapped by `watchNet(c, label)` so the net pane
colours their connections.

## 9. Tools the model can call

`lib/agent/tool-requests.js` `TOOLS`: `list_directory`, `read_file`, `grep`,
`insert_above`, `edit_file`, `write_file`, `for_each`, `run_command`,
`ask_user`, `restart_harness`, `spawn_agent`. `executeTool(name, args, ctx)`
runs them; file writes go through the journal (`/undo`). Which tools exist in a
turn: `runToolLoop` filters by `forEach`/`opts.omitTools`/`toolAllowed(mode, name)`.
`lib/agent/modes.js`: `plan` read-only, `auto` free, `manual` asks for every write and
command, `edits` (default) free writes, asked commands. Changes to the
harness's own files always ask (`approveSelf`, `--self-edit` to waive). You
can now also choose "Yes, whole session" to remember your preference for the
duration of the session.

`spawn_agent` → `spawnAgent` (`repl.js`): isolated conversation, either another
ollama-repl instance found by `lib/agent/peer.js` (`findPeers`, `askPeer`) or the same
process with another model; chosen by `Delegates.rank` and recorded
(`/delegate good|bad`).

## 10. Failover: what happens when a request fails

All inside `chatRound` (`repl.js` ≈1028), in this order, each step either
`continue`s the loop with another model/route or falls through:

1. **Cooling route**: `providerHook.pf.cooling(...)` → skip to the next provider.
2. `chatRoundOnce`. On error: `classify(e)` (`provider-fallback.js`) and
   `recordLocalFailure` (`availability.js`, shadow block so the model is not
   picked again at once).
3. **Short rate limit**: the model's `availability` entry says it is back within
   120 s → wait on the same model (`waitUntil`), keeping the prefix cache.
4. **`autoSkipHook`** (`/model skip` automatically, ≤ `AUTO_SKIPS`=8 per round):
   the gateway ran out of models, an upstream failure, a gone model, a timeout, or any limit (`classify(e).kind
   === 'limit'`: 429, 402; decided 2026-12-04 after C1: a pinned model whose keys are paused answered 429 "N keys
   are paused by provider free limits", which matched none of the older texts, so with no warm standby the round
   fell to the local 4B model while 240 gateway models were ready);
   picks the **next model by rating** (`pickNext` with `rate: rateOf`, standby first).
5. **Standby**: a warm standby model takes the turn if the error is transient
   (`isTransient`).
6. **`Failover`** (bridge, pinned site only): next site + `failoverHook.handoff`
   (compacted conversation, `buildHandoff`) + `onSwitch`.
7. **`providerFallback`**: endpoint refuses/out of quota/down → next provider,
   finally local Ollama.
8. **Backoff** (`BACKOFF_SECS` 30/45/60) with everything released, then surface the error.

**The hop line (design 2026-11-25).** One automatic skip is one transcript line, not
three or four (the "no model could serve..." wave note, the skip note and the
"switching to" note used to follow each other per hop, and a run of nine hops
filled the screen). It is printed once the next model is known, in `/model skip`:

    ⇄ SPENT  REASON[: N models of P1, P2, P3 +K more][, back TIME]  →  NEXT  rating R

Rules: the spent model and the next one are named, coloured by strength tier
(`strengthColor`); providers teal, times amber, the reason red (amber for a plain
rate limit), the arrow lime; at most 4 providers are named, the rest is `+K more`;
without colour (piped) the same text. A skip typed by the user keeps its own notes
and the chooser. The `failover` event text is unchanged. A single-model hop names
the provider that served the spent model (`via`: the last request's platform, else
the only provider the gateway lists for it) as `provider/model`.

**The give-up panel (2026-11-25).** When every route failed and the round waits before
trying again (`chatRound`, backoff), the message is an amber panel in the TUI (a card
when piped or without TUI), not one long line: the
title `every route failed · waiting 30s · retry 1/3`, then one line per route
(`routeFailure`: provider dim, model by strength colour, the first sentence of the
error cut at 90 characters, the gateway's "Soonest cooldown reset" as an amber
`back in ~48s`). The full error stays in verbose mode.

**A switch to another provider or the local model does not stick (decided 2026-11-26, D11).** Each round
starts on the client the caller holds; step 1 routes it away while its route cools down (30 s to 60 min by the
kind of failure) and the transcript names the switch once (`providerNoted`). When the cool-down ends the
primary route is tried again, which is wanted: the local model is a stop-gap, not a new home. A user who wants
to stay switches the model with `/model`.

**Why the provider fallback and `/handoff-model` stay outside the one order (decided 2026-12-04, D14).** The one
next-model order (`pickNext`: standby, then best rated, steps 4 and 5) ranks models *of one gateway* by routing
score and rating. The provider fallback (step 7) is a different thing: it leaves the endpoint, and its candidate
list is the local Ollama model only (`localCandidate`, chosen from `--local-model`, `qwen3:4b-instruct`, then the first
installed model), which has no rating, no routing score and no availability entry to rank by. Folding it in would give
`pickNext` a candidate it cannot score. It is the last resort, tried only when no gateway model can answer, so it
needs no place in the order. `/handoff-model` is not a failover target at all: it names the local model that
*writes the summaries* (`/handoff`, `/compact`, `/brief`, the failover handoff), and it never answers the user's
turn. The two options may name the same model by default but are set independently (`--local-model` against
`--handoff-model`). Rule: a model that can answer the user's turn joins `pickNext` (it needs a rating); a stop-gap
on another endpoint stays in `ProviderFallback`; a model that only summarizes stays in `handoffModel`.

**Transient or not (decided 2026-11-26, E7).** `causeOfStatus(status, code)` (`lib/failover/cause-of-status.js`)
reads the HTTP status and the gateway's `error.code` first (`upstream_error`, `rate_limited`, 429/5xx, 401,
400/404/413/422 = the request itself is wrong); only a failure without either (a dead connection, a timeout)
is classified by the regex over its text. `isTransient`, `isTransientProbe` and `diagnose` all go that way;
probe results carry `status` and `code` for it.

**Mid-stream failure (decided 2026-11-26, D9).** A streamed reply can fail after text was printed: a limit,
an outage, a connection cut (`dropped after N ms`). Rules:

- What was printed of the *answer* is kept (`e.partial`, set by `chatRoundOnce` from the tokens it wrote);
  reasoning text is not kept, it is shown but not part of the conversation, and a failure with only reasoning
  shown simply asks again.
- The next try, on whichever route the steps above pick (the same one for a cut connection, once; another one
  for a limit or an outage), is sent the conversation plus the partial text as an assistant message plus one
  user message, `CONTINUE_PROMPT`; these two messages are for that request only, never stored in the history.
- The continuation prints without a new reply mark, right after the text already on screen, and the round's
  result is the partial text followed by the new text, so the history holds one reply.
- Tool calls are only complete at the end of a stream, so a cut one is never kept: with no answer text shown
  the round is asked again from the start; with text before it, the continuation repeats the call.
- Failures keep adding to the partial (a second cut continues after both parts). The retry of a cut
  connection is made once per round and not past the token budget; a limit or an outage goes through the
  steps above as before. `repairTurn` is not involved: the turn never failed.
- A continuation costs the whole prompt again; that is the price of not losing a long reply.

Skipped models live in `skippedModels` (Map, 10 min, `skipModel`, `releaseRecovered`
ends self-set skips when availability shows recovery) and are saved over `/restart`.

## 11. The gateway subsystem

`lib/gateway/freellm.js` `Gateway` wraps an `OpenAIClient` pointed at a freellmapi.
Two APIs:

- **Public** (`/v1/...`, the client's key): `/v1/usage` (month ledger, `byPlatform`,
  `byKey`), `/v1/providers`, `/v1/quota-forecast`, `/v1/models` (catalog,
  `execution_status` ready/needsKey/exhausted, `context_window`).
- **Dashboard** (`/api/...`, needs a session): `/api/keys` (keys: cooldowns,
  caps, `maskedProxyUrl`, `keyless`, `modelScope`), `/api/keys/providers`,
  `/api/fallback` (+ `/routing`, `/rate-limit-usage`, `/token-usage`,
  `/penalty-inspector`), `/api/models`, `PATCH /api/keys/:id {proxyUrl}`,
  `DELETE /api/keys/:id/cooldowns`, proxy settings.

Session token: `Gateway.login()` tries `FREELLMAPI_DASHBOARD_TOKEN`, then
`FREELLMAPI_EMAIL`/`PASSWORD` (`POST /api/auth/login`), then the token of a
logged-in dashboard tab over CDP (`lib/gateway/cdp-token.js`). `gateway.dashboard` is
true afterwards; `hasLimits` says the limit APIs answer; `isBridge` marks a chat-bridge.

`Gateway.refresh(force)` (throttled by `REFRESH_MS`=3 s) fills `state`
(`usage`, `rate`, `budget`, `dashModels`), writes `saveQuota` (quota snapshot is
loaded first at startup, `snapshotAt` marks stale data), and runs the
**reports**: `#reportQuota` (80/95/100 % of the month budget → `emit('quota')`),
`#reportKeys`, reachability events.

Text views: `usageText`, `keysText`, `providersText`, `forecastText`,
`quotaText`, `modelsText`, plus `availability.js` `limitsText`/`limitedText`.
All tables use `fitTable` (§15) and one line per entry at any width.

`gatewayRef` (module level) is the same object as `gateway` for module-level
helpers (`modelInfo`, `ratingInputs`).

## 12. Availability, rating, exploration (choosing models)

Three data sources combine into "which model next":

### Availability (`lib/gateway/availability.js`, `loadAvailability(gateway)`)

Joins `/v1/models`, `/api/models`, the rate-limit and token-usage tables, the
penalty inspector and `/api/keys` into `av.byModel: Map<id, entry>` with
`{blocked, permanent, until, approx, kinds[], blocks[], platforms[], status,
intelligence}`. `kinds`: `rpm tpm rpd month cap cooldown ip credit tier scope key exhausted`.
The gateway reports exhausted-ness, not recovery times: `until` is computed
(minute window ≤ 60 s, key cooldown expiry, next UTC month, daily window ≤ 24 h
marked `approx`). `IP_ERROR` (regex over the last upstream errors) relabels a
cooldown as `ip`. Learned cooldowns and local shadow blocks are persisted
(`cooldowns.json`). `reportChanges(av)` diffs consecutive loads and emits
"limited / usable again (pace time over / accessible after IP change)"
events; `noteIpChange()` marks an exit-address change for 15 min.

**Provider blocks (decided 2026-12-04, D5, harness side of gateway proposal 3.7).** The gateway lists a model
`ready` while its provider is `rate_limited` in `/providers`. Rule: a model the gateway calls usable becomes
blocked (kind `provider`, "the provider is rate limited") when every platform it is served by is `rate_limited`
in `/providers`; platforms `/providers` does not list count as usable, so one healthy route keeps the model
open. `until` is the earliest `resume_at` of those providers (none: no end shown). The gateway's own verdict
wins when it already blocks the model. `/providers` is asked with the other tables; if it does not answer, no
provider block is applied. Pure function `applyProviderBlocks(byModel, providers, now)` in
`lib/gateway/provider-blocks.js`, test `tests/test-provider-blocks.js`. Success: probes failing with
rate-limited on a model that was listed usable drop (measure with `usage-baseline.js`/exploration verdicts).

**Load rules (2026-11-25, measured with a fake gateway of the live size: 699 models, 1500
rows, 83 keys, `/v1/models` 359 KB).** One `loadAvailability()` blocks the loop for 0.5-1 s
(compute 250 ms, the rest decoding and `JSON.parse` of 7 responses). Callers that finish
together run their continuations back to back in one pass of the loop, so a few
concurrent loads are one multi-second freeze (the 4.8 s and 9 s stalls in the strace logs).
Rules: (1) a load that is in flight is shared by every caller (`loadAvailability(gateway)`
returns the same promise); `{ fresh: true }` is for a caller that just changed gateway
state (proxy, cooldowns): it waits for the running load, then runs its own; (2) `groupId`
is memoised per display name; (3) the IP-error regex runs once per provider row, not per
cooldown of each key. `lib/lag.js` (section 2) shows what is left.

**The timed refresh (decided 2026-12-04, D3).** Skips are released and the routing-health numbers move only when a
load runs, so `watchPace` (its 10 s tick) loads the availability when the last one is 60 s old or older, the
session is idle (`!repl.busy`) and no exploration is pending; then `drawStatus`. Never while a request or stream
runs (the 0.3 to 1 s block would stall the chunks; a failing round loads by itself anyway), never twice in a row
(`loadAvailability` shares a running load, and the age test counts any load, from whoever). No new TTL: `/api/models`
and `/api/fallback/routing` are already asked once a minute (`SLOW_TABLES`), which is exactly this period; the
other five tables (usage, limits, penalties, keys) carry the cooldowns the load exists to refresh, so they are asked
every time. A timed load is therefore 5 requests; the cost that is left is N1's. Not done: a refresh during a
request.

### Edit checks (`lib/agent/edit-check.js`, decided 2026-12-04, L1 and L2)

Rules that reject a write before it happens, in `runToolLoop`, so no file is touched and nothing has to be
undone: the model gets an `error: ...` result and tries again. A rejection is cheaper and safer than an
auto-`/undo` after the write (the journal restores whole files, and a wrong write may already have been read back).

1. **`for_each` for a repeated job (L1).** The request (the last user message that has `.request`) repeats a
   change (`repeatsChange`: every/each/all and a change verb, the same test that adds the `for_each` note to
   the prompt) and the model starts with `insert_above`, `edit_file` or `write_file` without having called `for_each`
   in this loop: the first such write is refused with "use for_each". Once per loop: a model that insists
   goes through on its second try, so a request that only sounds repeated is never blocked. Only where
   `for_each` is offered (not inside an item, not in a sub-agent that omits it).
2. **Item name in the anchor (L2).** Inside a `for_each` item (`opts.item`) whose text is an identifier, an
   `insert_above` anchor must contain it as a word; an anchor on a neighbouring declaration is refused with the
   line the model should have used. Items that are not identifiers (paths, phrases) are not checked.
3. **Comment-only task (L2).** `omitToolsFor` already withholds `edit_file`/`write_file` for a comment-only task, so
   nothing can be removed; `insert_above` text must then consist of comment lines (`/* ... */`, ` * `, `//`, `#`,
   blank) only, else it is refused. The auto-undo of the earlier plan is replaced by this pre-write check.
4. **`max_lines` (L2).** An `insert_above` text over `MAX_INSERT_LINES` (40, a guess: a doc block of a function is
   10 to 20 lines) is refused with the line count, because items that paste a whole copied block are the failure this
   catches. Open: tune the number from real item logs.

All four are pure (`editRejection({...})` returns `null` or `{ text, nudge }`), tested in `tests/test-edit-check.js`.

### Rating (`lib/gateway/rating.js`)

`score(rec, inputs)` → 0..100: intelligence (gateway score or name tier, up to
55), context window (+4..−4), learned adjustment (decays, half-life 7 days,
capped ±25) and request reliability (`reliability(ok, fail)`: −10..+10, steep near 100 %, weighted by the request count, 0 without data), latency, probe result (tier 0/1), state
now (limited −40, cooling −10, quota nearly used −8). Limit-type failures
(429, quota, cooldown) do not count against the model. `Ratings` persists to
`ratings.json`; `recordResult` (real requests, from `onMeta`), `recordProbe`
(exploration; transient failures are ignored). `repl.js` glue: `ratingInputs(id)`,
`ratingOf(id)` with a 5 s `rateCache` invalidated by `availability.at` and
`ratings.version`, `setRater(ratingOf)` so every list sorts "best first" via
`rateOf`. **Perf rule**: `modelInfo(id)` uses an indexed `WeakMap` (`infoIndex`);
never scan the budget rows per call (that cost 27 s once).

**Headroom (decided 2026-12-04, B3).** `quotaLeft` is per model: it sums the month's budget of every platform that
serves the model, so a model on a nearly spent provider and the same model on a fresh one look alike, and a big
provider keeps being chosen after failures (kilo took 17 of the 38 picks after a failure on 2026-11-25). Headroom is per
platform (`lib/gateway/headroom.js`): `1 - used/budget` summed over the platform's rows that have a budget
(`gateway.state.budget.models`), null when none has. A model's headroom is the best of the platforms that serve it
(the gateway can route to that one), null when no platform's is known; a platform without a cap says nothing, it is
neither good nor bad. `score()` adds a term: under 10 % left -10, under 30 % -4, over 70 % +2, else 0. The term is
small on purpose: it breaks ties between models of equal quality and moves a model only a few places, so a much
better model on a spent provider still wins. Keys cooling and the day window (requests left) are B4, which shares
this definition. Checked against the live gateway on 2026-12-04: only 12 of 47 platforms have a month budget in
`/api/fallback/token-usage`, and **kilo has none** (10 rows, `budget` 0, no `rpdLimit`, no `tpdLimit`), so this term
leaves kilo's rating alone and does not by itself lower kilo's share after failures; it helps late in the month for
the platforms that do have a cap (groq, google, cloudflare, ...). Open: a load-share term (a platform that carried
most of the recent requests is the one most likely to be limited next; `usage.jsonl` has the platform of each
request), needs a decision and the B1 data.

### Exploration (`lib/gateway/exploration.js`)

`Exploration.run(ids, makeClient, {concurrency=2, tools, deep, force, diagnose,
platformsOf, priority, onEvent, onResult, onDone})`: background worker lanes on the main loop.
The queue goes by `priority(id)` (`exploreOrder` in `repl.js`: served in the last 24 h,
then rating); a model whose platforms are all busy (a transient diagnosis with `retryAt`
in this run) is skipped, not cached (`skipped` event and count).

- **Tier 0** (`probeUsable`): one tiny request with a `ping` tool (does it answer,
  call tools, how fast). **Tier 1** (`probeDeep`, only for `deep(id) > 0`, i.e. the
  30 best rated, `deepFor` in `main`): a fixed synthetic compacted conversation
  (`lib/gateway/probe-context.js` `buildProbe`: system prompt, summary with filler, harness
  tool schemas, three "needles" at 10/50/90 % depth) sized to a quarter of the
  model's window (`deepBudget`, 1.5k–12k tokens); it must report the facts in
  one `report_findings` call (`grade`). Budget 1500 reply tokens, one retry with 3000 when
  the reply was cut off at the limit after all facts were recalled. Result in `entry.deep`.
- **Failures are diagnosed in the worker** (`opts.diagnose` = `diagnoseModel`,
  `lib/agent/diagnose.js`): error text + the gateway's state for the model, provider
  and keys; a "flaky" verdict (second try answers) re-runs the probe. Stored:
  `diagnosis {cause, detail, transient, retryInMs, steps}`, `retryAt`.
  `isTransientProbe(e)` (busy provider) → no rating penalty, retry in 10 min;
  a real failure retries after 1 h (`FAIL_TTL_MS`) and keeps the model out of the
  startup list; tier-1 failures retry after 6 h.
- `fresh(id)` / `needsDeep(id)` decide what is probed again; `force` (sweep) ignores the cache.
- Results cache: `exploration.json`, key `ORIGIN|MODEL`; `setLive` adds reachability/limit state.

Wiring in `main()`: `exploreEvent` (events + one live panel per worker lane,
verbose-only), `explored` (rating update, standby fill, `considerTakeover`),
`refreshExplored`, `showLikelyRoutes` (startup panel: 8 best rated, probe column
fills in), `/model health`, `/model explore PATTERN` (sweep), `/model sweep`.

### Scopes

`keyScope` (`/model key:ID,...`, restricts to models a key reaches,
`lib/gateway/key-models.js`) and `modelScope` (`/model a,b,c`) combine in
`inKeyScope(id)`; `pickNext(..., {allowed: inKeyScope})`, the likely-routes list,
standby and takeover honour it. `inKeysOnly` (key scope alone) is used by the
sweep so a sweep can find models outside the list.

## 13. Standby, takeover, handoff, compaction

- **Standby** (`--standby`, `lib/failover/standby.js`, `refreshStandby`/`standbyHook`): the
  model the gateway would pick next (by rating), pinned and probed so it is warm;
  `/standby`. Used by failover step 5 and as a sub-agent model.
- **Takeover** (`considerTakeover`, `lib/failover/takeover.js`): when `explored()` finds a
  tool-capable model that `betterReason` calls better (stronger tier, or
  ≥2× faster) *while a request runs*, the running model pauses at its next step
  (`takeoverHook.hold`), the candidate gets a compacted handoff, says what it
  would do (`stepText`), the user is asked (`repl.choose`), then the model is
  switched. `--no-takeover` disables; declined models are not proposed for 30 min.
- **Handoff / compaction** (`lib/failover/handoff.js` `buildHandoff`): base messages stay,
  last N turns (`--handoff-turns`) verbatim with big tool results clipped, older
  turns summarised by a *local* Ollama model (never the exhausted site; a plain
  `digest` if it is unreachable). `compactHook` runs it at `--compact-at` % of the
  window or on `/compact`; `handoffHook` is `/handoff-model`.

## 14. Proxy and IP handling

Why: keyless providers and some keyed ones limit per IP address.

- `lib/gateway/proxy-probe.js`: reads/sets the gateway's upstream proxy, measures its
  overhead (`measure`), asks the exit address (`exitIp`), and `newExit` opens the
  Tor control port itself (`AUTHENTICATE`, `SIGNAL NEWNYM`, `QUIT`; no script).
- `lib/gateway/ip-check.js` `externalIp`: direct or via SOCKS, several "what is my IP" hosts.
- `lib/gateway/ip-fix.js`: `ipCandidates` (keyless keys with limited models),
  `ipProxyTargets` (keyless keys, and the keys of a provider with several keys only while it is IP-limited), `ipProxyReleases` (those keys back to direct),
  `setKeyProxy`, `clearCooldowns`.
- `main()`: `/proxy [on|off|exit|keyless [apply|clear|fix]|auto]`; `fixKeyless`
  (route keys through the proxy, NEWNYM, probe the new address, clear cooldowns,
  test one request per provider, a second round if needed); **`autoProxy`** (default
  on; startup + when a platform turns IP-limited + every 5 min; targets: keyless keys, keys of an IP-limited multi-key provider, releases of the latter 30 min after the limit; only if the proxy
  answers; `--no-auto-proxy`); `watchPace` (every 10 s, "pace time ran out" events)
  and `recheckAfterIpChange`.
- **Automatic exit change**: `autoExit` (called by `watchPace`) asks Tor for a new exit when every
  keyless provider is exhausted (`keylessExhausted`), at most every 10 minutes (`AUTO_EXIT_GAP_MS`),
  prints the `ip-pane` panel and schedules `exploreKeylessAgain` (a background probe of the unverified
  keyless models); the Tor control host is `torHost(socksUrl)` (`TORHOST` wins). Off with
  `--no-auto-proxy` or `/proxy auto off`.
- The net pane marks each connection `SOCKS`, `DIRECT` or `SOCKS/DIRECT` (`netRoute`).
- Limits of the detection (see `TODO.md`): "per IP" is inferred (keyless flag,
  error text matching `IP_ERROR`); the gateway exposes no per-IP flag.

## 15. The terminal UI

### `lib/tui/tui.js` `Tui`

Rows: transcript scroll region on top; a rule with the activity (spinner);
input rows (grow with text); status rows (3). Everything printed with
`console.log` while the TUI is active goes through `Tui` into a flat history:

- `#hist` lines with parallel `#kinds` (0 always, 1 verbose-only, 2 compact-only)
  and `#owner` (panel id). `setVerbose(on)` switches views, past lines included;
  `write(text, kind)` appends.
- **Panels**: `openPanel(text, kind)` returns an id, `updatePanel(id, text)`
  splices the lines and repaints at most every `REPAINT_MS`=120 ms.
  `repl.js` wraps them: `showPanel`, `keepPanel` (full text for `/view N`),
  `livePanel` (returns `{n, update}`), `backgroundReport` (live "loading …"
  panel, then the result).
- **Repaint rule (decided 2026-12-04, H2, less flicker).** `#drawHistory` and `drawPane` write only the rows
  that differ from what they painted last (`#shown`, `#paneShown`: the clipped row text), and a row is written
  as its text followed by an erase to the end of the line, never erased first, so a changed row is never
  blank on screen even without synchronized output. The caches are dropped (the next paint writes everything)
  whenever something else changed the cells: `write()` (the terminal scrolled or wrote into the rows),
  `#layout` (resize, input rows, resume after a full-screen view), `setPane`, and a box drawn by
  `setOverlay`. A panel update whose lines are the same as before returns without a repaint
  (`updatePanel`), and the prompt listener of `ChatREPL` sets the prompt once per turn of the loop however many theme
  changes came in (the palette listeners stay synchronous: derived colours must be current at once).
- **Split pane** (`setPane(fn)`, `drawPane`): right-hand column (≥80 cols);
  content from `paneLines` (`repl.js`): `diff`, `git`, `status`, `net`.
  `/split [diff|git|status|net|off|next|prev]`; keys in `ChatREPL`:
  F2/Shift-F2, Alt-1..4, Alt-0, Alt-\\, Ctrl-X d/g/s/n/o/Tab (`SPLIT_CHORD`).
  `tui.width` excludes the pane; use `panelInner()` for table widths.
  `status` and `net` read the process's sockets (`ownSockets`): lws connections come from
  `LWSContext.sockets()` (rule of 2026-11-26: the harness has no reference to the contexts its
  clients create, so the static is the way in), and `ss` stays for what lws cannot know (bytes
  sent/received, rtt, kernel state, queues, unix sockets). `ss` entries are joined to lws
  sockets by the local+peer pair and gain an `lws` field `{ id, protocol, buffered }`; a
  connected lws socket `ss` did not list (timeout) is added as an `ESTAB` entry with zero
  counters; an `lws.so` without `LWSContext.sockets` leaves the plain `ss` result. `ss` is a shell pipeline
  per poll, 80 ms of kernel time on this host, much more on a host with thousands of
  sockets). Polling rule (`pollDelay`, `lib/project/resources.js`, 2026-11-25): 1 s while a request
  is in flight (the panes show live traffic), 3 s while idle, and never sooner than 5 times
  the duration of the last poll, so `ss` takes at most about a fifth of one core however
  slow it is. Rates are computed from the time between polls, so the interval does not
  change their meaning.
- Drawing: `drawRule`, `drawStatus`, `drawInput`/`drawEditor`, `ensureInputRows`,
  `suspend()`/`resume()` around the pager (alternate screen).

### `lib/tui/chat-repl.js` `ChatREPL extends REPL`

- `handleCmd(expr, from)` (submitted line): queueing while busy (`#queue`,
  `restoreQueue`, `dropQueued`), steering (`Ctrl-X Ctrl-S` → `sendNow`, stop words
  cancel the request), `onImmediate`/`immediate` (instant commands run beside a
  running request), `/model NAME` while busy switches and re-sends.
- `runNow(line)`: run a command from a shortcut key at once.
- **Dialogs**: `choose(question, options, {view, drop})` — options are strings or
  arrays of cells (aligned columns, `drop` = column indexes dropped first when
  narrow, selected row highlighted, long lists scroll with PgUp/PgDn/Home/End),
  `confirm`, `ask`. A control-socket line answers a dialog too.
- `openPager(title, text, {select})` → `Pager`. Select mode: cursor, marks
  (space, shift+↑↓ range, `a`, `c`), actions (`Enter`, `e`), column filters
  (←/→ focus a header, type to filter, Backspace, Ctrl-U, Esc Esc) with the
  table rebuilt by `select.build({rows, focus, filters})`; only visible rows are
  decorated (the cut is the slow part).
  **Selecting many rows (decided 2026-12-04, asked for `/model health` filtered to `usable`).** Every way of
  selecting **marks the rows directly** (the box turns `◉`); there is no second "selection" highlight, and space
  stays the toggle of the one row under the cursor. Keys: Shift+↑/↓ one row, Shift+PgUp/PgDn a page and Shift+Home/End to
  the ends extend the range from where it started (the rows between the start and the cursor, marks made before kept);
  Ctrl+A marks every visible row (like `a`; the rows a filter hides are not touched). All of them also work while a
  column filter has the focus: they leave the header and act on the filtered rows at once; typing, Backspace, Ctrl-U
  and space-as-text stay in the filter. Mouse (a pager with `select` asks the terminal for drag reports while it is open,
  sends the mode again every `MOUSE_REASSERT_MS` as the theme editor does, and gives the TUI's click mode back on close):
  a left press moves the cursor to the row, Shift+press extends the range from the cursor to the row, Ctrl+press toggles
  that row, a left drag marks the range from the pressed row to the row under the pointer; the wheel scrolls as before.
  Not done: dragging past the top or bottom edge does not scroll, no "select all" entry in the context menu (it does
  not open in a pager), clicking a header does not focus its filter.
- Keys registered in the constructor: Shift-Tab/Alt-Tab (mode), Ctrl-O (verbose),
  Ctrl-X chords, PgUp/PgDn, split keys. **`ChatREPL` has exactly one
  `handleKey`** (§22); chord and dialog logic live in it.

### Rendering helpers

- `lib/look.js`: palette (`STOPS`, `ACCENT`, `WARN`), `note(text, kind)`,
  `card(emoji, title, items, colour)` (title + indented bullets),
  `panel(title, text, cols, {max, more, border})`, `meter`, `quotaCell`, `pctCell`.
- `lib/session/usage-stats.js` **`fitTable(width, make, flex, drop)`**: `make(bar)` returns
  rows with meters of `bar` cells; meters shrink (6, 3, 0), flexible columns
  (indexes in `flex`) are cut with an ellipsis (ANSI-aware `cut`), columns in
  `drop` disappear in order. Rule: **one entry, one line, at any width**.
  Use it for every table; `formatTable` only for fixed-size output.
- `repl.js` helpers: `fgHex`, `strengthColor(tier)`/`tierOf(id)` (the rainbow of
  `/model list`: model names are coloured by strength everywhere),
  `leftCell(id)` (what is left of a model), `likelyModels` (picker candidates).

### Verbose and events

`ui.verbose` (Ctrl-O): full tool results, every request/response with headers,
reasoning, raw content (`lib/tui/rawcolor.js`). Background events
(`lib/events.js`: `emit(kind, text, level)`, kinds `explore gateway quota key
failover standby takeover rating proxy`; levels good/info/warn/bad) go to a ring
buffer (1000), `/events`, and — through `setSink` — to the transcript tagged
**verbose-only**. `decorateExplore` gives explore lines emoji/colour; `setNamer`
colours model ids by strength.

### Status bar (`statusLines`)

Left: mode, project path; centre: effective model (`routeName`), routed-via,
provider; right: context meter. Second row: last usage, last error (shown 90 s,
then a failure count), session totals, quota meters, key/model scope marks,
routing health. Third: hints.

## 16. Commands: how they are wired, how to add one

A slash command touches up to six places:

1. **`runLine`** (`repl.js`): `if(prompt === '/x' || prompt.startsWith('/x ')) { ... return; }`.
   Keep handlers short; put logic in a `lib/` module and test it.
2. **`HELP_TEXT`** (one line per command, argument syntax first) — `/help` and
   the README must agree.
3. **`HELP_SECTIONS`** (the `/help` grouping) and **`REPORT_COMMANDS`** (commands
   whose output is shown as a report panel).
4. **`INSTANT`** regex list in the `!piped` block (≈5155): commands that may run
   while a request is running (read-only views, flags). `GATEWAY_VIEW` routes
   `/gateway ...` to `reportLine` → `gatewayView` → `backgroundReport` (non-blocking).
   **Rule (decided 2026-12-04): a command is instant when it does not send anything to the model, does not change
   the conversation (messages, undo stack, summary) and does not end the process;** it then must not wait for the
   running request or for a stalled connection (what it needs from the network is asked asynchronously). Instant
   because of that: `/theme` (the full-screen editor holds the streamed output and replays it on close),
   `/sessions`, `/env`, `/model skip|unskip|health|list`. Still queued: `/clear /reset /undo /compact /handoff
   /brief NAME /each /js /skill NAME /restart /exit` (they change the conversation or the process), `/model explore`
   and `/model sweep` (they load the gateway with probes while a request runs).
5. **`completeArgs(cmd, args, word)`** (Tab completion), plus the `case '/x':` list.
6. **`README.md` and `TODO.md`** (project rule: update the subproject `TODO.md`
   whenever work changes the state of what it describes).

Slow commands must not block: use `backgroundReport(prompt, async () => text)`
(live panel) or a worker + `emit`. Output while a request streams goes straight to
the transcript; do not open a panel that captures stdout in an instant command.

## 17. Control socket, peers, delegation

`lib/agent/control-socket.js` `ControlSocket`: a Unix socket `$XDG_RUNTIME_DIR/ollama-repl/o<pid>.s`
plus `<pid>.json` (name, model, root). Client → server: lines of input (Ctrl-X
Ctrl-S prefix steers). Server → client: JSON lines `hello accepted output
waiting ready info activity`. `activity` phases: `request reasoning answer
toolcall toolresult idle`. Started by `--listen` or `/remote-control`
(`startControl` in `main`). `control.event/update/activity` calls are scattered
through `chatRound*`, `runToolLoop`, failover (`providerHook.announce`).
`ctl.js` is the client; `lib/agent/peer.js` lets one session hand a task to another
(`findPeers` on the same root, `askPeer`), used by `spawnAgent` and `/delegate`.
`--worker` makes a session a delegate target.

## 18. Persistence: every file the program writes

| Path | Writer | Content |
|---|---|---|
| `~/.config/ollama-repl/settings.json` | `config.js` `setSetting` | defaults for options (`SETTINGS`) |
| `~/.config/ollama-repl/env` | user | `KEY=VALUE` environment (`FREELLMAPI_*`) |
| `~/.config/ollama-repl/system.md` | user | replaces the built-in system prompt |
| `~/.config/ollama-repl/delegates.json` | `delegates.js` | sub-agent model track record |
| `~/.cache/ollama-repl/sessions/<key>/session.json` | `SessionStore` | `version`, `updatedAt`, messages, baseline, queue; written via `.tmp` + rename, an unreadable one is kept as `session.json.corrupt` |
| `.../session.log`, `history`, `state.json`, `diffs/` | `SessionLog`, `ChatREPL`, `session-cache.js`, `FileExchange` | transcript, input history, name/model/project/title/message count, saved `settings` and `skippedModels`, the `/model` pattern, file diffs (see "Sessions" below) |
| `~/.cache/ollama-repl/exploration.json` | `Exploration` | per-model probe results (`ORIGIN\|MODEL`) |
| `~/.cache/ollama-repl/ratings.json` | `Ratings` | per-model rating state |
| `~/.cache/ollama-repl/usage.jsonl` | `appendUsage` | one line per request (trimmed to 90 days); the other clients (explore, standby, sub-agent) log theirs with `label`, the main client has none, and the baseline counts turns from the unlabelled rows only; `attempt` = n-th automatic skip retry of its round (0, the first try, is not written); `proxied` = upstream went through the gateway's socks proxy (true/false, absent if unknown), the baseline lists a proxied platform as its own row (`kilo +socks`) |
| `~/.cache/ollama-repl/events.jsonl` | `appendEvent` | the `quota`, `failover` and `proxy` events (30 days), read back with `readEvents` |
| `~/.cache/ollama-repl/quota.json`, `quota.jsonl` | `saveQuota` | last gateway snapshot; 15-minute history (180 days) |
| `~/.cache/ollama-repl/cooldowns.json` | `availability.js` | learned cooldowns, shadow blocks |
| `~/.cache/ollama-repl/logs/` | `session-cache.js` `debugLogPath` | `-x` debug logs |
| `$XDG_RUNTIME_DIR/ollama-repl/` | `ControlSocket` | sockets and info |
| `/tmp/ollama-repl-restart-<pid>.json`, `$TMPDIR/ollama-repl-resume-*.json(.bak)` | restart (§19) | restart request, resumed state |

### Tool-call view of /context and /log (decided 2026-12-04)

`/context tools` and `/log tools` list only the tool traffic of the history: the assistant messages that carry tool calls and
the `tool` result messages, one line each, without the chat turns. Each line keeps the number the message has in the full
list (`/context`: its index in the whole context; `/log`: its index among the conversation turns), so `/context show N` still
selects it. A call line shows the tool name and its arguments as JSON cut at 80 characters; a result line shows the tool
name, the char count and the first 80 characters, like `summarizeMessages`. With `-x` the raw message objects of the same
selection are printed. Why: the full tool traffic is otherwise only in `<model>.log`, and a long session buries it between
the chat turns. Not decided: a `tools` filter for `show`/`save`/`copy` (they already take a selection by number).

### `/context usage`: where the window goes (decided 2026-12-05)

Like Claude Code's `/context`: a grid of the model's window, and the tokens per category. Bare `/context` is this view
(also `/context usage`); the message list moved to `/context all` (changed the same day: the usage picture is what one
wants first). `/context show|save|copy` and `/context tools` are as before. Instant (read-only, sends nothing).

- **Categories**, in this order: `system prompt` (`messages[0]` when it is a system message), `project scan` (the other
  messages before `baseMessageCount`), `tool schemas` (the JSON of the tools the mode offers), `user`, `assistant` (text
  and its tool calls as JSON), `tool results`, then `free space` and `compaction buffer` (the part of the window above
  `compactAt` percent, where `/compact` fires on its own). A category without tokens is not listed.
- **Numbers are estimates**: characters / 3.5, like `estimateTokens`. When the last reply reported its prompt tokens, a
  line says so (`last reply: 11.2k prompt tokens`), so the estimate can be checked against the real count.
- **Grid**: 10 x 10 cells, one cell per 1% of the window, a glyph and a colour per category; a category with tokens gets at
  least one cell, the rest are shared by largest remainder; the buffer cells are the last ones, free space before them.
  Without a known window (a provider that does not tell it) there is no grid, only the table, and the percentages are
  of the total.
- **Layout**: grid left, table right when the width is at least 64 columns, else the table under the grid.
- Not done: per-message size bars, a count per tool name.

### Sessions (decided 2026-11-26)

- **Key.** `--name NAME` is the key. Without it the key is `BASENAME-HASH`: the project directory's name and a
  hash of its real path (`lib/session/session-cache.js` `sessionKey`). The model is **not** part of the key any more, so
  switching model keeps the conversation. A directory of the old form `MODEL-HASH` for the same project is adopted
  (renamed, the newest one) the first time. Two live sessions on one key share and clobber one `session.json`:
  give each its own `--name`.
- **`session.json`** `{ version: 1, updatedAt, messages, baseMessageCount, queue }`, written to `session.json.tmp` and
  renamed, so a crash leaves the old file whole. A file that cannot be read is renamed to `session.json.corrupt` (never
  overwritten, a note says so) and the session starts cold; a file without `version` is version 0 (same fields).
- **`state.json`** is the session's metadata and settings, small, read without opening the conversation:
  `{ version, updatedAt, name, provider, model, modelPattern, root, startRoot, roots, env (names), title, messages, settings, skippedModels }`.
  `title` is the first prompt (60 characters), `messages` the count. `settings` holds `mode`, `stream`, `think`,
  `temperature`, `numCtx`, `maxRounds`, `scan`, `verbose`, `fallbackModel`, `root`; it is written whenever one of them
  changed (after every turn and every command). `allowPaid`, the `--no-*` switches and the cdp endpoint are **not**
  saved: a paid or reduced run is decided at every start. `skippedModels` keeps entries until they expire.
- **Working directory (decided 2026-11-26).** `state.json` also keeps `startRoot` (the real path of the directory the session
  was first started in, never changed afterwards), `root` (the directory it is in now, the last one) and `roots`, the
  chain of directories: `[{ at, root, how }]` with `how` = `start` (the first entry), `cd` (a `/cd`), `--root` (a later
  start with `--root` that named another directory than the last one) or `fallback` (the last directory was gone); a directory equal to the previous entry is not
  added, and the chain keeps the first entry and the last 99. `/cd` appends to it at once and writes a `CD: OLD -> NEW`
  line to `session.log`. A plain start works in the directory it was launched from (`--root` names another one and wins); it
  is added to the chain as `start` when it differs from the last entry. (Decided 2026-12-04, replacing "a start goes on in
  `root`": the key is the project directory, so a `/cd` elsewhere in an earlier run must not move the next start away
  from the project it is named after; a start in `~/Sources/quickjs/qjs-lws` landed in `~/Sources/dejavu`.) Only
  `--resume` (the restart of a running session, which carries its `root`) goes on where the session was. `pickRoot` in
  `session-cache.js` is no longer used at start. All paths are absolute and real (symlinks resolved). The browser shows `started in` and `moves` when the session has been elsewhere.
- **Environment (decided 2026-11-26).** A session records the environment variables it uses, values included (API keys
  are the point: a session can be taken up from a shell that does not export them). Which: the ones the run reads for its
  provider (`relevantEnv`): `NAME_API_KEY` and `NAME_API_URL` of the provider alias (`OPENAI_*` for plain openai),
  `GEMINI_API_KEY`, and for freellm `FREELLMAPI_URL`, `FREELLMAPI_KEY`, `FREELLMAPI_DASHBOARD_TOKEN`; nothing else of the
  environment. Where: `sessions/KEY/env.json` `{ version, updatedAt, vars: { NAME: value } }`, **mode 0600** (written to a
  0600 temp file and renamed), kept apart from `state.json`; `state.json` and the browser only carry the **names**
  (`env: [...]`). Values never go into `state.json`, `session.log`, `/export`, the debug logs, a handoff or what is sent
  to another session; displays mask a secret (a name with KEY, TOKEN, SECRET, PASSWORD or AUTH: the first 4 and last 3
  characters of a value of 16 or more, else `***`; a URL's `user:password@` part is masked). At start a recorded variable
  that the provider needs and that is not set in the environment is set from the record, and the note names it (masked);
  a variable that is set always wins and replaces the record at the next save. `/env` shows the record masked, `/env forget`
  deletes the file; `/sessions prune` deletes it with the session. A recorded value can be stale: a refused key shows up
  as the provider's error, and `/env forget` is the way out.
- **Precedence** at start: command line, then the session's saved `settings`, then `settings.json`, then the built-in
  default. `--resume FILE` (restart) still overrides all of them, as before. The saved `name` is reused unless
  `--name` is given or another live session has it.
- **Listing and cleanup.** `/sessions` (and `--sessions` on the command line) list the saved sessions, newest first:
  key, age, messages, model, project, title. `/sessions prune [DAYS]` / `--prune-sessions DAYS` delete the ones not
  touched for DAYS (default 30) except live ones. Nothing is deleted without being asked.

### Spend on direct providers (decided 2026-11-26)

Found when a `--provider cerebras` session (qwen-3.8-27b, 528 model turns in an hour, every turn resending the whole
history) used up a quota that `/usage` never showed.

- **Usage is recorded for every provider.** `usage.jsonl` gets a row per request also without a gateway: `origin` is the
  endpoint of the client (`baseUrl`, or `ollama://host:port`), `platform` the provider name (`cerebras`, `gemini`, ...).
  `/usage history` therefore also covers direct runs (it filters by origin only when a gateway is in use).
  `quota.jsonl` stays gateway-only (it snapshots the gateway's own counters).
- **Token budget.** `--token-budget N` (default 1000000 for a direct hosted provider, i.e. not `ollama`, not the freellm
  gateway; 0 turns it off) caps the prompt+completion tokens one run of the REPL spends. It is checked before every model
  round: over the budget the tool loop stops with a note and no new request goes out, also for a `continue`. `/budget`
  shows spent and limit, `/budget N` or `/budget off` changes it for the run. The reason is that `maxRounds` is per prompt
  and a `continue` restarts it, so nothing else bounded a long autonomous job.
- **Context window.** A direct provider has no window to ask for, so `--num-ctx` (default 16384) is also the size the
  history is kept under: old tool results are elided to it, and auto-compaction (`compactAt` percent of it) works as it
  does for Ollama. Raise it with `--num-ctx` for a model that takes more. Elision only touches tool results; user and
  assistant text is left to compaction.
- **Failover line.** The line names the candidate by its own `label` (`ollama/qwen3:4b-instruct`), not by running the
  client's label function on the candidate record (that printed `cerebras/undefined`).

### Attaching files named in a prompt (decided 2026-11-29)

`attachFiles` (`lib/project/file-refs.js` `extractFileRefs`) reads the paths, globs and directories typed in a prompt.
A glob such as `tests/test-*.js` once matched about 60 files and the first 12 in alphabetical order were attached
(a quarter of the context for files nobody asked for). The rules now:

- **The limits follow the model.** `attachLimits(window)` turns the context window in tokens (`ctxWindowNow ?? opts.numCtx`,
  the number the status line, compaction and `/brief` use; read per prompt, so a `/model` switch changes it) into the
  limits of one message. Attached text may take about 8% of the window (3 characters per token):
  `total = clamp(window * 3 * 0.08, 8 KB, 64 KB)`, one file `clamp(0.4 * total, 4 KB, 20 KB)`, the file count
  `clamp(floor(total / 4 KB), 2, 12)`, the broad-glob limit `clamp(files + 2, 4, 14)`. Examples: a 16k window (the
  `--num-ctx` default) 8 KB / 4 KB / 2 files / 4 matches; 128k 30 KB / 12 KB / 7 / 9; 1M the caps, 64 KB / 20 KB /
  12 / 14. An unknown window counts as 16384. Not used yet: the room that is left in the window (a long conversation
  attaches as much as a fresh one).
- **A bare wildcard is not a glob at all.** A token whose last path segment has nothing but wildcards in it
  (`*`, `**`, `***`, `?`, `[...]`, `{...}`; so also `./*`, `src/*`, `**/*`, `lib/**`) names no file: it is ignored,
  not expanded, not counted, not mentioned (make output and shell prose are full of them). A wildcard next to
  something literal (`*.js`, `test-*`, `src/*.c`) is a glob and still bound by the limit below. A directory is
  attached by `src/` (a few of its source files), not by `src/*`.
- **A broad glob attaches nothing.** A glob that matches more files than the glob limit is too broad to mean "these
  files": none of its matches is attached or listed one by one. The message names it once: "`tests/test-*.js` matches 63
  files, none attached (too broad): name the files you mean, or use grep / list_directory". (A pasted plan or a make
  log that mentions `*.js` or `lib/*` no longer floods the request.)
- **A glob inside quoted prose is not a glob (2026-12-04).** A glob that appears only inside a double-quoted span that
  contains whitespace ("all *.js files are wrong") is part of a sentence, not a file pattern: it attaches nothing and is
  not named. A glob in a quoted span without whitespace ("src/*.js"), or anywhere outside such a span, still counts; a
  literal file name in the prose still attaches. Only double quotes count: an apostrophe ("don't ... lib/*.js ... it's")
  would pair up wrongly and hide a real pattern. Backticks mean code and are not prose either.
- **Priority.** The budget is spent on literal file paths first (in prompt order), then on the matches of a narrow
  glob, then on the picks of a directory (`src/`). Before, whatever came first in the text won.
- What does not fit is named with size and lines (`Not attached`), at most `MAX_REFS` 10 rows and "... and N more".
- **The note on screen** lists at most 6 names of files not attached and counts the rest.
- Unchanged: `MAX_DIR_FILES` 4, templates (`lib/{name}.c`, `<name>.c`) are not paths, generated and binary files
  are only named or skipped.

### Session browser (decided 2026-11-26)

`/sessions` in the TUI opens a full-screen browser (`lib/tui/session-browser.js`, hosted by `ChatREPL#openSessionBrowser`
like the pager: alternate screen, keys go to it first, the mouse wheel is up/down). Without a TUI (piped, `--sessions`)
and with `/sessions list` the same sessions are printed as the text table; `/sessions prune [DAYS]` is unchanged.

- **Layout.** A header line, the **list** on top (about 45% of the rows, at least 3), a rule, the **details** of the
  highlighted session below (the rest, at least 6), a key line. The list scrolls so the highlighted row is always
  visible; the highlighted row has a background colour over the full width. Columns: marker (`*` running here, `●`
  running elsewhere), key, age, messages, model, project, title; each is cut to its width, the title takes what is left.
- **Details** (for the highlighted row): key and name, state (this session, running in pid N, or saved), project,
  provider/model, message count and size of `session.json`, last update (absolute and age), the saved settings, the
  title, and the last prompt and the last reply (two lines each; read from `session.json` when the row is highlighted,
  cached per key, nothing is read for a file over 8 MB).
- **Keys.** Up/Down (j/k), PgUp/PgDn, Home/End move; **Enter or `l` loads**; **`i` inspects**; `q`, Esc Esc, Ctrl-C close.
  Inspect opens the pager with the whole conversation (a header per message, long messages cut at 2000 characters,
  tool calls as one line) and returns to the browser on `q`.
- **Load** switches this process to that session: it restarts like `/restart` but with `--name KEY` (the key is the
  session's directory name, so the saved conversation and settings come back), no `--resume`, no harness check (the code
  did not change). Its `--model` is dropped when the saved provider is the one running now (the session's own model comes
  back), else kept. The conversation of the session being left is already saved (after every turn). Refused with a
  message in the key line: the session that is open now, and one that another process is running (use
  `ollama-repl-ctl -s NAME`). The new process runs under the key as its name.
- Not in this version: filtering by typing, deleting from the list (use `/sessions prune`), renaming.

### Theme editor (decided 2026-11-29)

`/theme` in the TUI opens a full-screen editor for the colour palette (`lib/tui/theme-editor.js`, hosted by
`ChatREPL#openThemeEditor` like the session browser). The colours are edited with `rgbPicker`/`rgbKey` of
`terminal/widgets` (qjs-modules). The change is **live**: every edit recolours the running TUI at once.

- **Mutable palette.** `lib/palette.js` stays the one place with the colours, but they are no longer frozen: the
  scalar colours are `export let` (importers see the live binding), `STOPS` and `TOOL_COLORS` are changed in place,
  `ACCENT` and `WARN` follow `STOPS[0]` and `STOPS[2]` (they are not entries of their own). New API: `ENTRIES` (the
  editable colours: name, group, description, in list order), `getColor`, `setColor(name, '#rrggbb')`, `resetColor`,
  `onThemeChange(fn)`, `themeOverrides()` (only what differs from the defaults), `loadTheme(obj)`.
  `THEME` (a string, the theme's name) is not an entry.
- **Cached colours.** A module that turned a palette colour into a module-level constant (`HL` in `look.js`,
  `fg(P.X)` in `markdown.js` and `rawcolor.js`, `CUR` in `session-browser.js`, `ROLE_COLOR` in `repl.js`, `ps1` of
  `ChatREPL`) re-derives it in an `onThemeChange` listener, or computes it per call. A colour that is read where it
  is used needs nothing. Rule for new code: never cache a palette colour at load.
- **Persistence.** `theme.json` in the config directory (`~/.config/ollama-repl/`): `{ "FILE": "#ffcc00", "TOOL_COLORS.grep":
  "#3e6efa", "STOPS.0": "#2dd4bf" }`, **only the colours that differ from the defaults**, so a changed default reaches
  the user for everything not edited. `palette.js` reads it when it is first imported (before any consumer builds a
  cache); an unreadable file, an unknown name and a value that is not `#rrggbb` are ignored. Written with
  `writeConfigFile` (write + rename). Colours are stored lower-case.
- **Layout.** Header, the **list** of entries (group headings, a swatch, the name, the hex, `*` when it differs from
  the default), a rule, the **picker** (`rgbPicker`: three sliders and the preview with the hex) and a **sample**
  line of the entry in use, a key line. The editor's own header and swatches use the palette, so they change
  while editing.
- **Keys.** The editor has two focuses. *List* (the start): Up/Down (j/k), PgUp/PgDn, Home/End choose the entry;
  Enter, Tab or Right go to the picker. *Picker*: Up/Down/Tab choose the channel, Left/Right change it by 1
  (Alt 4, Shift 16, Ctrl 64), Home/End set 0 and 255 (all as `rgbKey` does); Esc or Enter go back to
  the list. In both: `r` resets the entry to its default, `R` resets all (live, not yet saved), `s` saves
  `theme.json`, `u` goes back to the last saved state, `q`, Esc Esc or Ctrl-C closes. Closing with unsaved
  changes says so once (key line) and a second `q` closes and keeps them for this run only.
- **Piped / no TUI.** `/theme` prints the entries with their hex; `/theme reset` deletes `theme.json` and resets
  the running palette.
- Not in this version: typing a hex value, several named themes, light-background themes. Mouse and the preview pane
  are the next step, below.

#### Theme editor: panel styles (decided 2026-12-04)

Panels have two looks, and the theme editor chooses per panel **type** which one and in which colour:

- **border**: a rounded box in the colour, the background is the terminal's own (nothing is painted, so it also works
  on a light terminal). `terminal/widgets` `panel(.., { kind: 'box', border })`.
- **fill**: no border, the whole panel on a background of the colour, one blank row above and below.
  `panel(.., { kind: 'plain', background })`: the look the net pane cards already have.

- **Types** (`PANEL_TYPES` in `palette.js`: name, group, description, default mode and colours):
  `thinking` (the reasoning panel), `tool` (tool call, result and diff panels), `request` (the verbose request and
  reply panels), `error`, `warn` (give-up and "keyless exhausted" panels), `info` (quota, help, keys, about, ip
  change, loading, `/view`: every panel that has no type of its own), and the eight net pane cards `net.model`,
  `net.sub`, `net.standby`, `net.explore`, `net.compact`, `net.cdp`, `net.http`, `net.tcp` (today `TYPES` in
  `net-pane.js`).
- **Style of a type**: a mode (`border` or `fill`) and **a colour per mode**, so flipping the mode brings back a colour
  made for it (a bright border colour as a background would hide the text). The defaults are fixed copies of what the
  panels had before they were typed (`info` the default `ACCENT`, `error` `ERROR`, `warn` `WARN`, `request` and
  `tool` `SHELL_VAR`, `thinking` `CORAL`), each with a dark fill; the net cards start in fill mode with the colours of
  `TYPES` and a bright border. They no longer follow the entry: editing `ACCENT` recolours notes and the prompt, the
  border of the info panels is `PANEL.info`.
- **API** (`palette.js`): `PANEL_TYPES`, `panelStyle(type)` returns the options for `widgets.panel`
  (`{ kind: 'box', border }` or `{ kind: 'plain', background }`), `getPanelMode`, `setPanelMode(type, mode)`; the type's
  colour of the active mode is an entry of `ENTRIES` named `PANEL.<type>` (group `panels`), so `getColor`, `setColor`,
  `resetColor` and the change event work as for any colour. `look.js` `panel(title, text, cols, { type })` takes the
  style of the type below the explicit options, so a call site says what the panel *is* (`{ type: 'thinking' }`), not
  which colour it has. A site that still passes `border` keeps it (it wins over the type).
- **theme.json**: flat like the rest, only what differs from the defaults: `"PANEL.thinking.mode": "fill"`,
  `"PANEL.thinking.fill": "#102030"`, `"PANEL.thinking.border": "#e07a5f"` (the stored names of the two colours and the
  mode); an unknown type, a bad mode and a value that is not `#rrggbb` are ignored. The one entry `PANEL.<type>` of
  `ENTRIES` is an alias for the colour of the active mode (never written).
- **Editor**: the entries of the group `panels` are rows with a mode chip (`[border]` or `[fill]`); the picker edits
  the colour of the active mode; the key `m` flips the mode of the selected panel row (list or picker focus; a row
  that is not a panel type ignores it, and the key line names `m` only on a panel row). `r` resets mode and both
  colours of the type. Marker colours of the cell map go to the active mode, so a click on a sample panel selects its
  type.
- **Sample**: one small panel per type with a one-line body, drawn through `look.js` `panel`; the eight net cards as two
  rows of one-line chips (`legendChip`, the legend of the net pane), in their mode: on the background in fill mode, in the
  colour in border mode. The sample grew by about 24 lines; the preview scrolls to the selected entry.
- **Net cards in border mode** (built): `block()` in `net-pane.js` passes `type: 'net.<kind>'`; the card keeps its outer
  width (the lines are cut and padded to the width as before) and is one row taller than the filled card.
- **A panel with a background AND a border (decided 2026-12-05, asked in the theme editor)**: a panel type has three
  settings, not two: its **mode** (`border`: a box on the terminal's background, `fill`: a borderless rectangle on its
  background, `both`: a box on its background, `widgets.panel({ kind: 'box', border, background })`), and its two colours
  (`PANEL.<type>.border`, `PANEL.<type>.fill`, both stored all the time). `m` on a panel row cycles border → fill → both.
  The entry `PANEL.<type>` names the colour that is shown: in `both` mode the border colour; the picker edits it, and `b`
  switches the picker to the background colour and back (the key line and the name line say which one: "editing border" /
  "editing background"); `r` resets the mode and both colours. In `both` mode a cell of the sample that is the border or
  the background of the type selects that type's row (both colours carry the type's marker in the cell map). The cell map
  is built again after a mode change (the layout of the sample changes with the mode). Old `theme.json` files keep working
  (`border` and `fill` are still valid values); `both` is saved as `"PANEL.<type>.mode": "both"`. The net card legend chip
  in `both` mode is the label in the border colour on the background colour.
- **Separator between cards of one colour (decided 2026-12-04)**: in fill mode two cards of the same kind one under the other
  (several `model` connections) have the same background and run together into one block. `stackBlocks()` in `net-pane.js`
  puts a one-row separator between such neighbours: a light horizontal line (`─`) in black on the colour of the kind, as wide
  as the cards. Cards of different kinds, and every card in border mode (they have their own border), get none.
- Not in this version: a text colour per panel type, typing a hex value (see the list above), a per-type gradient.
- **`/theme list` (piped listing, decided 2026-12-04, not built yet)**: a panel row shows its mode after the hex, `PANEL.thinking
  #e07a5f [border]`, and carries the `*` when the colour **or the mode** differs from the default: `*(default #e07a5f, border)`
  names the default mode with the default colour of the active mode. The line is `themeListLine(entry)` in `theme-editor.js`
  (the list row `rowText` and this line share the chip), so a test can read it.
- **Open (2026-12-04)**: net card border mode and `legendChip` have no test (`tests/test-net-pane.js`); `look.js` `panel({ type })`
  has no test of the drawn output, only `panelStyle()` is tested (`tests/test-panel-type.js`, a tty test); nothing has been tried in
  a real terminal with live panels while the mode flips (`TODO.md`, theme editor 0).

#### Theme editor: pick a colour from a preview (decided 2026-11-29, not built yet)

To change a colour "directly", the editor shows a sample screen and the user points at a cell; the entry that coloured
the cell is selected and edited with the sliders. There is no way to read what the terminal shows at a cell (the
terminal owns its screen, `terminal/screen.js` is only a write buffer), and a shadow screen would need a terminal
emulator (scroll regions, scrollback), so the sample is **built by us** and its cells are known by construction.

- **Sample.** A fixed set of lines made with the real functions of `look.js`, `markdown.js` and `rawcolor.js`: banner
  line, panel with border and header, a tool line per kind, a note, a warning, an error, highlighted text (file,
  tokens, size, time, number, arrow), a model reply with inline code and a fenced block, a diff, a shell command, a
  selected and a marked row, the status colours. `sampleLines()` returns the lines as strings.
- **Cell map.** `cellMap(lines)` renders the sample **once with every entry set to a unique marker colour** (entry
  `i` is `#0000` + `i` in two hex digits; at most 255 entries, a test checks it). The markers go in with
  `loadTheme()` (one change event, because look.js, markdown.js and rawcolor.js cache SGR strings and only re-derive
  on the event) and the saved colours go back the same way in a `finally`; the sample is therefore built between the
  two events by `sampleLines()` called inside `cellMap`. The SGR of the result is parsed by `sgrCells()` of
  qjs-modules (`terminal/style`: generic, rows of `{ ch, w, fg, bg, bold, dim, ... }`, state carried across lines;
  ollama-repl only adds the marker lookup) and each marker is turned back into the entry index. Two entries with the same real hex stay
  distinct, which a lookup by colour could not do. The map is rebuilt when the width changes, not on every colour
  change (the entry of a cell does not change with its colour).
- **Gradients.** `gradient()` blends the three `STOPS`; a blended marker is not a marker. A cell whose colour is no
  marker maps to the nearest of `STOPS.0..2` by its position in the run (first third, middle third, last third).
- **Drawing.** The preview is drawn with the real colours: the same lines as the sample, not the marker version
  (`previewLines`, which re-emits the parsed cells and underlines those of the selected entry). It sits **right of the
  list** when the terminal has `WIDE_COLS` (112) columns or more (the list takes `LIST_WIDTH` 50, the preview the rest,
  at most 120); narrower terminals have no preview, the list keeps the whole width (the first plan, a preview between
  list and picker, would take the rows the list needs). The preview is scrolled so that the first row that shows the
  selected entry is in view (`previewTop`); the map is rebuilt when the width changes, not on every colour change.
- **Selecting.** The left button on a preview cell selects the entry of that cell's foreground (the background when
  the cell has no foreground marker, e.g. a selected row); the list cursor goes there and the focus stays on the list.
  `Tab` or `p` on the list (when the preview is shown; on a narrow terminal Tab still goes to the picker) moves a cell
  cursor in the preview, drawn in reverse video, starting at the first cell of the selected entry: arrows and
  `hjkl`, PgUp/PgDn, Home/End move it, Enter selects the entry of that cell, Esc, Tab or `q` go back. A cell without a
  marker (plain text in the terminal's own colour) says so in the key line and selects nothing. The left button on a
  list row selects that entry too (a heading row does nothing).
- **Mouse.** While open the editor needs mouse reports: when the TUI has them on already (`tui.mouse`, passed as the
  `mouse` option) it only uses them, otherwise it turns them on (`mouseEnable`) and off on close. `chat-repl.js`
  `handleMouse` hands the raw report to the editor's `mouse()` when the pager has one; `decodeKeys` of the raw input
  gives the mouse key (1-based `x`, `y`). The wheel moves the list 3 rows; over the picker's three slider rows it
  changes that slider instead. A click on a slider sets the channel to the column (`rgbKey` with `row` the screen row
  of the first slider, `col` 3 because `rgbPicker`'s lines start after two spaces of indent, and `width`). A left drag that began on a
  slider row follows the pointer (drag mode, see "Speed and steps"), also when the pointer leaves the three rows.
- **Speed and steps (decided 2026-12-04).** Measured on a 148 column terminal: a frame cost 140 ms, 134 ms of it
  the preview (`previewLines`: `sgrLines` of the sample 61 ms, a `JSON.stringify` per cell 22 ms, the runs 13 ms); the
  list and the pickers cost 8 ms. With the key repeat of the terminal (about 30 keys/s) every key queued a 140 ms
  frame, so the editor lagged behind the fingers. Rule: **a key redraws at once with the preview of the last full
  frame, and the preview is rebuilt only when no key came for `PREVIEW_IDLE_MS` (80)**: the state (colour, channel,
  cursor) takes every key, only the expensive redraw is dropped. The first frame and a resize build the preview at
  once. `cellsToSgr` builds its run key without `JSON.stringify`. Steps with Left/Right in the picker (and the
  wheel): plain ±1, Alt ±4, Shift ±16, Ctrl ±64 (HSV: the same counts of the channel's unit, clamped to its range). Mouse: the
  editor asks for drag reports (`mouseEnable(out, 'drag')`, mode 1002) while it is open, also when the TUI had click
  mode on, and puts the TUI's mode back on close; a left drag on a slider sets the value to the column under the
  pointer (`rgbKey` and `hsvKey` already take the `drag` action), a release ends it. **The mode is sent again every
  `MOUSE_REASSERT_MS` (1000) while the editor is open** (found 2026-12-04 in gnome-terminal: after the editor opened,
  clicks and drags selected text most of the time, because the terminal had dropped the reporting mode; a trace of the
  editor on its own (`editor-trace.js reassert`) worked every time, without the re-send it mostly did not; nothing in the
  program turns the mode off, the cause in the terminal is not known). Cost: 16 bytes a second.
- **Tests.** `sampleLines()` fits the width; `cellMap` finds every entry that the sample uses; two entries with the
  same hex map apart; a gradient cell maps to a `STOPS` entry; a click at a known cell selects the expected entry
  (all without a terminal). Entries the sample cannot show are listed by the test, so a new palette entry that is not
  in the sample is noticed.
- **Open.** Colours that only appear in situations the sample cannot stage (a spinner state, the raw verbose view
  of a long response) are reachable by the list only. Picking from the real transcript (tagging `style()` output at
  write time) is not planned.

#### Keyboard help and the context menu (decided 2026-12-03, built: the table, `/keys`, the menu items, the menu box and the openers)

The keys are spread over four places (the base REPL's emacs keys in qjs-modules' `repl.js`, `chat-repl.js`, the
pager / session browser / theme editor, the dialogs) and the README. They are collected in **one table**,
`lib/tui/keys-help.js` (`KEY_SECTIONS`: sections of `[keys, what]` rows), and everything else is made from it.

- **`/keys [WORD]`** (alias `/shortcuts`) prints the table, as a panel in the TUI and as plain text when piped; with a
  word only the sections whose title contains it. It runs at once, also while a request is running. `/help` lists
  it and the startup tips name it.
- **README.** The section "Keyboard shortcuts" between `<!-- keys:begin -->` and `<!-- keys:end -->` is the table as
  markdown (`keysMarkdown()`). `tests/test-keys-help.js` fails when the README block differs from the table;
  `UPDATE=1 qjsm tests/test-keys-help.js` rewrites it. The table is the source, the README is never edited by hand.
- **What the table holds.** Only keys that exist in the code; a key that is added or changed in `chat-repl.js` or a
  full-screen view is changed in the table in the same change.
- **Context menu (step 2, not built).** A floating box over the transcript like tmux's pane menu: items with their
  shortcut in parentheses, separators between groups, unavailable items greyed out (cancel with nothing running).
  Opened by a right click, by `Ctrl-X` then `m`, or by `Alt-M` (the same pattern as the split pane: one key, with a
  `Ctrl-X` fallback where the terminal does not pass it; `F1` is not used, terminals keep it for their own help).
  Arrows and Enter, the hotkey letter or a click choose, Esc closes. An item runs the same command or key as its
  shortcut. The items come from the same table (rows that name an action, not the input-line editing keys), so the
  menu cannot show a key the table does not have.
- **Menu items in the table (built).** A row of `KEY_SECTIONS` may carry a third element, a list of
  `{ label, run, shortcut?, when? }`; `menuItems()` returns them flat in table order with the section title as `group`
  (the menu draws a separator where it changes). `run` is either a command line starting with `/` (submitted as typed)
  or `{ key }`, the raw bytes fed to the key handler as if typed (Ctrl-O is `'\x0f'`), so an item does exactly what its
  shortcut does. `shortcut` is the text in parentheses (none: the label is the command). `when` is `'running'` or
  `'idle'`: the item is greyed out in the other state (cancel and send-now need a running request). Input-line
  editing rows have no items. The commands that open a screen (`/theme`, `/sessions`, `/keys`) have no key, so they
  sit in their own table section "Commands with a screen of their own". `tests/test-keys-help.js` checks the shape.
- **The menu box (built).** `lib/tui/menu.js` holds pure functions, no I/O: `menuModel(items)`
  (a separator where the group changes; a hotkey per item, the first letter of a word of its label that no earlier
  item took, underlined; none for a disabled item), `availableItems(items, {running})` (sets `disabled` from `when`),
  `menuLines(model, {cursor, title, maxWidth})` (the box as SGR lines plus `rows[y]`, the item on each line),
  `placeMenu` (moved inside the transcript area), `menuHit(box, at, x, y)` (item under a screen cell, -1 border,
  undefined outside) and `menuKey(model, cursor, key)` (arrows, Ctrl-P/N, Home/End, PgUp/PgDn move over the items
  that can be chosen and wrap; Enter or the hotkey letter chooses; Esc or Ctrl-C closes; hotkeys of disabled
  items do nothing). It paints with the existing palette entries BORDER, SELECT_BG, MUTED and HINT, so `/theme`
  recolours it. The Tui draws it with `setOverlay({lines, x, y})`: the box is painted again after every write, pane
  and history redraw so output going on underneath does not cover it; moving or removing it draws the history
  again; a resize drops it (its owner draws it for the new size). It stays in `ollama-repl` until there is a second
  user (the `qjs-modules` session, asked 2026-12-04, recommends this; the API is kept free of ollama-repl
  specifics so it can move to `terminal/widgets`). A menu taller than the transcript area (17 items plus separators against about 20 rows on a 24-row terminal) shows a
  window of its rows that follows the cursor (`maxHeight`, `first`), with ▲ / ▼ in the border where rows are hidden.
  Tests: `tests/test-menu.js`, `tests/test-tui-overlay.js`.
- **Openers (built).** `ChatREPL.openMenu(at?)` (no pager and no dialog open, the TUI on): `Alt-M` and `Ctrl-X` then `m`
  put it in the lower left corner of the transcript, a right click (button 2, press) over the transcript opens it at the
  cell, moved inside the transcript by `placeMenu`; a second right click moves it. While it is open every key goes to
  `menuKey` and the wheel is ignored. A left click on an enabled item chooses it, on a greyed item or the border does
  nothing, outside the box closes it; a lone Esc closes it (`termReadHandler`). Choosing closes the menu first, then
  runs the item: a `/command` through `runNow`, Ctrl-C through `sigintHandler` (the abort of the running request),
  other raw keys through `handleKey` as if typed. The items are built when it opens (`running` = a request is in
  flight); a resize drops the box and with it the menu (`menuOpen` notices). `tests/test-menu-open.js` drives it headless. The drawing code is generic and goes to qjs-modules'
  `terminal/widgets` if it turns out so.

`XDG_CACHE_HOME`/`XDG_CONFIG_HOME` override the bases (tests set them to a temp dir).
All JSON writes use `writeConfigFile` (write + rename). Persisted data survives
a restart and is the source for startup lists (likely routes need no network).

## 19. Self-edit and restart

The harness can edit and restart itself (`/restart`, the `restart_harness` tool).

- `initHarness(root)` finds the source tree (`isSourceTree`: has `smoke.sh` and
  `repl.js`) — the running script, or one next to the project — and
  `snapshotHarness()` copies the running version aside (`harness.snap`).
- Edits to the harness's own files ask the user every time (`touchesHarness`,
  `approveSelf`, `--self-edit`); `SELF_NOTES` tells the model.
- `prepareRestart(opts, messages, base, overrides)`: runs the **check** first —
  from a source tree `sh smoke.sh repl.js` (≈13 s: imports of every `lib/**/*.js`,
  a few tests, a pty start with 8 commands; timeout 180 s), else `qjsm repl.js --help`.
  A failing check aborts and leaves the session unchanged. Then it writes the
  state (messages, model, mode, skips, queue, session id) to a temp file and
  returns the new argv (`--resume FILE`) and a fallback (the snapshot).
- `restartHook`: runs cleanup handlers, then either hands the request to the
  parent process that started it (`OLLAMA_REPL_RESTART_FILE`, exit code 75) or
  becomes a supervisor that `exec`s the new process, falls back to the snapshot if
  it dies within 15 s, and loops while children ask for another restart.
- The conversation, session id (sticky routing, handoff) and queue survive.

## 20. Tests and verification

- `tests/test-*.js`: plain scripts (they import `../lib/...`), run from this directory as `qjsm tests/test-x.js`; a test throws
  (or exits non-zero) on failure and prints `test-x: ok`. Run all:
  `for t in tests/test-*.js; do qjsm $t >/dev/null 2>&1 || echo FAIL $t; done`.
  They use mocks and fixtures only; **none runs against a live gateway** (see
  `TODO.md` for what was never seen in a real terminal).
- `tests/test-pager-select.js` needs a tty (`script -qec "qjsm tests/test-pager-select.js" /dev/null`);
  it skips itself otherwise.
- `smoke.sh [REPL.js]`: the restart gate (§19); `SMOKE_ARGS`, `SMOKE_WAIT`.
- Syntax and names: `node --check file.js` is a fast pre-check (the code is plain ES modules);
  `node --expose-internals check-names.cjs repl.js $(find lib -name '*.js')` finds undeclared and doubly declared names.
- Health numbers: `qjsm usage-baseline.js --days 1` (before/after a change to failover or exploration).
- Add a test per new `lib/` module, named after it; keep tests independent of the
  network and of `~/.cache` (set `XDG_CACHE_HOME` to a temp dir *before* importing
  modules that read it, as `test-exploration.js` does).
- When a test needs the `terminal` module's speed or a real terminal, say so in its header.

## 21. Conventions and invariants

- **Language**: code, comments, docs, commit messages in English.
- **Comments**: block comments above functions explain *why* and the data shape;
  lower-case style, no ceremony. Public functions of a `lib/` module have a short
  usage example in the file header.
- **Surgical changes**; match the surrounding style (2-space indent, single
  quotes, `if(` without a space).
- **Commits**: stage files by name; no `Co-Authored-By` trailers in this project;
  every change of the harness is logged in `ChangeLog` in this directory (GNU
  style, format in the repo-root `CLAUDE.md`), not in the repo-root `ChangeLog`.
- **`TODO.md`** is the project's task list: every feature gets a "Done / Open"
  section; update it in the same change.
- **One entry per line in every table** (`fitTable`), colours via the shared
  palette (`look.js`), model names coloured by strength, times and percentages
  amber, good green, bad red/orange.
- **Never block the loop** (§2); **never scan big tables per call** (cache with a
  `WeakMap`/TTL); **never call `terminal.js` `truncate`/`wrap` on hundreds of lines
  per key press** (§22).
- **Background work reports through `emit`** (verbose-only) and only the result
  the user asked for goes to the normal view.
- **Hooks are module-level** (`let xHook = null`) and assigned in `main()`;
  `lib/` code never reaches back into `repl.js`.
- **Privacy**: the exploration and probes send only synthetic text
  (`probe-context.js`), never the user's conversation, to the many free providers.

## 22. Gotchas that have bitten before

- **Duplicate class methods**: in JavaScript the later `handleKey` silently
  replaces the earlier one. `ChatREPL` once had two; the Ctrl-X chord lived in
  the shadowed one and never ran. Grep `^  name(` before adding a method.
- **`terminal.js` width functions are slow** (`charWidth` scanned range tables
  per character; ~1.2 ms per line in `truncate`, ~2 ms in `wrap`). A 613-row
  list took ~0.8 s per key. Mitigations: decorate/cut only visible rows
  (`Pager#decorate`); a faster `terminal.js` is in the qjs-modules repo (install
  pending). Do not "fix" it in this tree.
- **Rating cost**: `modelInfo` must stay O(1) per call (`infoIndex`).
- **Epoll was not the culprit** for a blocked TUI: measure with `setTimeout` lag
  before blaming the event loop.
- **Panels capture stdout**: do not open a panel in a command that runs while a
  reply streams.
- **Lone Esc vs. Esc sequences**: the editor delivers Alt-keys as `ESC`+key and
  `Esc Esc` as one key string; chat-repl treats a lone Esc specially (≈line 255).
  Alt shortcuts may be eaten by the terminal; every shortcut has a Ctrl-X chord.
- **`QUICKJS_MODULE_PATH`** uses `;` and replaces defaults (§2).
- **`lws.so` single runtime** (§2); `cmake --install .` in the source root can
  delete the installed `lws.so` (see `examples/ollama-repl` README / registry notes).
- **freellmapi quirks**: the key in `X-Fallback-Trail` is an *ordinal* (`key2`),
  never an id; a successful request shows no key. Dashboard calls need a session;
  without one `availability`, ratings by quota, exploration diagnosis and key
  tables degrade (`gateway.dashboard`, `hasLimits` checks everywhere).
- **Transient vs real probe failures**: a busy provider must not lower a rating;
  `isTransientProbe` and `diagnose` decide; never treat a 429 as "model bad".
- **Exploration entries and needles.** A passed entry carries `v` 3 (tier 0 as it is now); an older pass is `verified` but not
  `current`, so the run asks it again from scratch (`Exploration#current`). The tier 1 probe takes `seed`
  (`needlesFor(seed)`, `lib/gateway/probe-context.js`): each run varies codename, port and owner, `grade` uses the probe's own needles;
  without a seed the fixed `NEEDLES` stay (tests).
- **Tor control.** `newExit` authenticates with `CTRLPASS`, else (a local Tor) with the control cookie (`torCookie`: `CTRLCOOKIE`,
  `/run/tor/control.authcookie`, `/var/lib/tor/control_auth_cookie`); `newnym` asks `GETINFO newnym-wait` and waits it out (at
  most 12 s) before `SIGNAL NEWNYM`, since Tor answers a throttled NEWNYM with 250 OK and builds no circuit; callers ask for the
  address again until it differs (`exitAfterNewnym`, `autoExit`, `/proxy exit`, the keyless fix). `/model health` and the sweep
  event show what the probes cost (`Exploration#cost`).
- **Proxy policy (decided 2026-11-26, A1).** A keyed provider goes direct, kilo included: the proxy adds latency to every
  request (about +0.5 s on kilo) and the usage data cannot show a gain. Only a keyless key (its quota counts per address) is
  sent through the proxy by itself. A keyed provider with several keys gets its keys on the proxy **only while one of its
  models is limited per IP address** (`ipLimitedPlatforms`, kind `ip`), and loses them again once no model of it has been
  IP-limited for 30 minutes (`ipProxyReleases`; hysteresis, so a limit that returns is not chased on and off); the release also
  runs at startup, which takes the keys the old policy put on the proxy (22 of kilo) off it. `autoProxy` does both.
- **Live refresh (2026-11-26).** Every 2 minutes while the session is idle and no exploration runs, `watchLive` refreshes the live state
  of the verified models (`refreshExplored(availability, { notify: false })`: the last availability and one TCP connect, no request to
  the gateway, no standby or takeover side effect); the status bar shows `⌕ usable/verified live` when nothing is being probed
  (`Exploration#liveSummary`). Open: the TCP check goes to the gateway, not to the model's upstream.
- **Sweep options (2026-11-26).** `/model explore [--tier0] [--workers N] PATTERN..`: `--tier0` skips the tier 1 context probe (a sweep
  that costs 2 requests per model and no 3 to 12k prompt tokens), `--workers N` sets how many models are asked at once (1 to 8,
  default 2: the `concurrency` of `Exploration#run`). The options are words starting with `--`; the rest are patterns as before.
- **Address change verdict.** After `noteIpChange` the models that were limited are counted again at the recheck 25 s or more later
  (`ipLiftTally`): one `proxy` event says how many limits the new address lifted, per kind (`req/min 8/10, req/day 0/20, ...`);
  the events are kept in `events.jsonl`, so the data to adjust `ipLimitedPlatforms`/`clearCooldowns` (which kinds really lift) builds up.
- **Proxy latency.** `/proxy` shows what the proxy adds per platform: the median time to the response headers of the proxied
  against the direct requests of the last 7 days (`proxyLatency`, `lib/session/usage-baseline.js`), for platforms with 3 rows of each.
- **Availability tables.** `/api/models` (the chain) and `/api/fallback/routing` change rarely and are asked once a minute
  (`SLOW_TABLES`, `lastTables`), the other five tables (usage, limits, penalties, keys with their cooldowns) every load;
  `{ fresh: true }` asks all of them. `av.keyCounts` (platform to enabled keys) lets `spentPlatforms` (`lib/failover/fallback-trail.js`)
  say that every key of a platform ran out in the trail of an answer: the models only that platform serves are skipped
  for `TRAIL_SKIP_MS` at once.
- **No per-item call that re-derives the whole catalog** (found 2026-11-25 in the real
  lag.jsonl: 31 `getFilteredModels` calls of 100-150 ms inside one 6.8 s stall, and the
  4.8 s stall of strace.log.txt, which sits between the end of a /v1/models download and the
  seven requests of the next load). `/model skip` of a spent provider called `skipModels(name)`
  once per model of that provider, and each call built `allModelNames()`, which filtered and
  sorted the whole catalog (699 names, rated) just to learn the names. Now `allModelNames`
  copies the names (O(n)), and the provider loop calls `skipModel` directly: the names come
  from the catalog already. `timed` rows in lag.jsonl carry `where`, the callers, so the next
  one is found without a perf recording.
- **No formatting or regex work inside a sort comparator** (found 2026-11-25 in a perf
  recording of a 6 s freeze: 61 % of the time inside `Array.prototype.sort`, 27 % in regex
  tests). `limitsText` formatted two table rows per comparison to read a flag that was
  known up front (570 ms for 1500 rows, 100 ms after), and `modelStatusTable` stripped
  colours with a regex per comparison. Work out the sort keys once per row (a `Map` or a
  field) and sort on those; `limitsText`, `limitedText` and `modelStatusTable` are `timed`.
- **Reasoning models** write their thinking into the content: the old
  system-prompt probe called them disobedient (16 of 276 models); tier 0/1 grade
  tool calls and recalled facts, not style.
- **Shadowed names**: QuickJS accepts a module-level function with the same name as an import, and
  the function silently wins (`exhaustedPlatforms` in `repl.js` once made the proxy trigger of
  `lib/gateway/ip-fix.js` inert). `check-names.cjs` parses with acorn, which rejects such a redeclaration, and
  also lists undeclared names (a missing import such as `fg` only throws when the path runs); run it
  before a commit.
- **`runCommand` must never read a pipe that a descendant may hold open** (found
  2026-11-25 in an strace of a 31 s freeze of the whole REPL: the `ss ... | grep`
  of `/split status` timed out after 3 s, the shell got SIGKILL, but `ss` kept the
  pipe's write end and the blocking `read()` on it hung the single thread until the
  user pressed Ctrl-C). Design: the command writes to an unlinked temporary file,
  not a pipe; after the shell exits (or is killed) the file is read, which never
  blocks, whatever a leftover background process does. Output is capped (4 MB: the
  command is killed beyond that). A pipe also deadlocked past its 64 KB buffer.
- **Restart safety**: anything the restart check imports must load without a
  network and without `~/.cache` state; keep `lib/**/*.js` import-clean.

## 23. Glossary

- **gateway / freellmapi**: the local OpenAI-compatible router over free providers.
- **bridge / chat-bridge**: free chat web sites behind an OpenAI API.
- **route**: `platform/model` a request is served by (`X-Routed-Via`).
- **row**: one provider's entry for a model in the gateway tables (`platform/modelId`).
- **model id**: the gateway's unified id (`groupId` merges provider variants).
- **READY / limited / cooling**: availability states; `kinds` say which limit.
- **pace time**: how long a window/cooldown still has to run before a limited
  model is usable again.
- **tier**: model strength 0 (strongest, violet) … 9 (unknown, green), from the
  gateway's `intelligence` or the name (`modelStrength`).
- **rating**: 0..100 "how good a pick is this model now" (`lib/gateway/rating.js`).
- **tier 0 / tier 1 probe**: the cheap tool-call probe / the synthetic-context probe.
- **standby**: the warm second model.
- **takeover**: a better model picking up a running task.
- **handoff / compaction**: the summarised conversation given to a new model.
- **sweep**: `/model explore PATTERN`, re-probing matching models.
- **verbose-only line**: transcript line of kind 1, visible only with Ctrl-O.
