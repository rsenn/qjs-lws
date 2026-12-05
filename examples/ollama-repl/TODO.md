## Open from the hiccup investigation of the REPL (2026-11-25, stdin unresponsive)

The two causes found are fixed (the blocking pipe read in `lib/run-command.js`; the slow `Array.sort` comparators in
`limitsText` and `modelStatusTable`) and the loop-lag instrumentation `lib/lag.js` exists. What is left:
- `/split status|net` spawns `ss` only while the pane is open, every 3 s (1 s with a request in flight, never under 5 times the last
  poll's duration: `pollDelay`); dropping `ss` altogether needs byte counters on LWSSocket (qjs-lws TODO.md).
- After the restart (A4): confirm that `/events lag` no longer names `limitsText` or `modelStatusTable`; (the comparators of `limitedText` and the ready-models list look the rating up once per model since 2026-11-26).
- Waiting for the next hiccup: read `/events lag` or `~/.cache/ollama-repl/lag.jsonl` first (the perf data of 23:09:38 shows no long CPU
  burst: that stall was waiting, not running).
- The 4.8 s stall is explained and fixed (2026-11-26): it is `/model skip` of a spent provider (listModels download, then the loop, then
  the load's 7 requests, as in the strace). The loop called `skipModels(name)` per model and each call filtered and sorted the whole
  catalog (`getFilteredModels` 100-150 ms; 31 calls in one 6.8 s stall of the real lag.jsonl). Confirm after a restart that no
  `getFilteredModels` rows come in bursts. Still unexplained: stalls of about 2.27 s every 6.5 s in phase `waiting` with no timed section
  (real lag.jsonl 00:37:59 to 00:38:12), and `writeQuota` rows of 300 to 980 ms (25 ms of work measured on the real files). `timed` rows
  now carry `where` (the callers); for the untimed ones record perf (`perf record -g -p PID`) while it happens.

# ollama-repl TODO (status 2026-11-26)

Every pending task of `doc/PLAN.md`, in the order to do them. The IDs are the plan's: the plan has the steps, files,
checks and details of each, this list has the order and the reasons for it. Size: S under an hour, M a session, L several
sessions. Owner: U the user, H this harness, G the freellmapi gateway, Q the qjs-modules session. Done tasks are
removed from here and from the plan (git history and `README.md` / `doc/ARCHITECTURE.md` have them). Defects are in
`BUGS`; the facts behind the health work are in `doc/HEALTH-EXPERIMENTS.md`, the gateway wishes in
`doc/GATEWAY-PROPOSALS.md`.

Checks before a commit: `for t in tests/test-*.js; do qjsm $t >/dev/null 2>&1 || echo FAIL $t; done` and
`node --expose-internals check-names.cjs repl.js $(find lib -name '*.js')` (undeclared and doubly declared names). `tests/test-theme-sample.js` skips itself when stdout is not a tty (the loop above counts that as a pass): run it
as `script -qec "qjsm tests/test-theme-sample.js" /dev/null`. Tests are in
`tests/` (`qjsm tests/test-x.js`, run from this directory); bare test names in the docs mean those files. After a
change under `lib/` run `cmake .` before `cmake --install`. Experiment rule: scripts that talk to the gateway use
`FREELLMAPI_URL` and `FREELLMAPI_KEY`, never `OPENAI_API_URL` (another service here).

## Priority order (most leverage first, 2026-12-04)

The metric: it helps ollama-repl get more useful work done, fail over better, or explore providers and models better. This is
a judgement from the task descriptions, not a measurement. Work down this list; the IDs are those of the sections below and of
`doc/PLAN.md`, which have the detail. Tiers 1 and 2 are what the next sessions take; re-rank when B1 has data.

Open decisions (the user), found 2026-12-04:
- The last-resort provider fallback still answers a user turn with the local Ollama model (`qwen3:4b-instruct`), although the local models are only meant for summaries (compaction, handoff). Switch it off by default (`--no-failover` is the existing switch) or keep it as a stop-gap? The 429 fix makes it rarer, not gone.
- A load-share term for the rating (a platform that carried most of the recent requests is the one likeliest to be limited next): kilo has no budget or limit in the gateway's tables, so B3's headroom cannot lower its share. Decide after B1.
- A2 DECIDED 2026-12-04 (see Tier 1, 4).

Tier 1, do first (they unblock or verify the rest):
1. A4 DONE 2026-12-04: installed from `qjs-lws/build/x86_64-linux-gnu`, no stale session runs any more, B1's clock started with the first new session at about 14:29 (the running session `qjs-lws`, pid 2528038, has the code of before the fixes of the afternoon: a `/restart` there picks up all of it)
2. C1 provoke a 429 and a mid-stream cut on a pinned model: DONE 2026-12-04 for the 429 (a flood of 40 requests made `gemini-3.5-flash` dry; the pinned model's 429 used to fall to the local 4B model, now it skips to the next gateway model) and the cut (D9: `asking once more (continuing the reply)`, stored reply joined). Open: the give-up panel after 3 backoffs (a fake server that answers 502 to everything shows it without touching the keys), a probe failure with status and code (E7), the `/last` trail on a skip
3. B1 fill the "after" column of the health baseline: FIRST PASS 2026-12-04 20:15 (4.5 h, 44 turns, `doc/HEALTH-EXPERIMENTS.md`: harness exceptions 0 of 12, kilo share 11 %); open: re-run on a full day (after 2026-12-05 14:30) and add `--since` to `usage-baseline.js`
4. A2 DONE 2026-12-04: nobody patches freellmapi, the harness mitigates what it can (`doc/GATEWAY-PROPOSALS.md`, policy); D4 to D8 are judged one by one for a harness-side mitigation
5. L1 + L2 DONE 2026-12-04 (`lib/agent/edit-check.js`, `tests/test-edit-check.js`): what is left is one live run on the slugify and `lib/path.h` tasks, and tuning `MAX_INSERT_LINES` (40, a guess) from real item logs

Tier 2, better failover and routing:
6. B2 faster switch on "All models exhausted" for a pinned model: first rule DONE 2026-12-04 (a limit 429 skips like an exhaustion, `chatRound`); open: the rest from the `attempt` rows once B1 has data
7. B3 failover headroom: DONE 2026-12-04 for the platforms that have a month budget (`lib/gateway/headroom.js`, `tests/test-headroom.js`); kilo has none, so the kilo share needs a load-share term first (decide after B1)
8. D5 `blocked` false negatives: BUILT 2026-12-04 as a harness-side provider block (`lib/gateway/provider-blocks.js`, `tests/test-provider-blocks.js`, ARCHITECTURE "Provider blocks"); open: a live check after a `/restart` (needs a rate_limited provider in `/v1/providers`) and the success measure (fewer probes failing on a listed-usable model)
9. D7 (G) route check for tool support before counting routes
10. B4 the req/day meter feeds the rating and the exit decision
11. C2, C3 likely routes, `/model health`, key spread; key restriction
12. D6 (G) daily resets as resets with the exact end
13. B5 which tokens `budget.totalUsed` counts
14. F3 queue limited models until their `until`
15. B6, D8 (G), D4 (G) base nemotron rerun, the invalid upstream key, the kilo key spread

Tier 3, long sessions and work quality:
16. I3 compaction accuracy
17. L3 `think` per round, Gemini thinking level, longer busy retries, several `for_each` items per request
18. Loop control open items: fuzzy rules for `grep`/`list_directory`, an optional `done` tool, `--max-stale` saved
19. I6 tool-use reminder, "already shown" set, cached directory reads, the `.so` project guess
20. I5 `tools: false` in `/v1/models` so the repl switches to `--no-tools` by itself
21. L4 a rename across files
22. I1 attachment limits and the allowance for named files
23. I4 takeover: abort an expensive in-flight request, hold sub-agents
24. L7, M1 the comment task on other providers; the binding demo re-run (gateway model)
25. L6 re-test piped input at `ask_user` and `[y/N]`

Tier 4, exploration and rating:
26. F8 fit the rating weights to `usage.jsonl` (after a week of data)
27. F9 a benchmark table by model family as a strength tie-break
28. F4 decide on the explored identity
29. F10 save `/model a,b,c` and the last sweep with the session
30. F6 rest make the TCP check connect to the model's upstream
31. C5, C4 a tier 0/1 sweep and the diagnosis steps; the Tor and proxy pass
32. E4 rest, E5 tune `ipLimitedPlatforms` from real verdicts; `/proxy keyless fix` per model
33. G1 rest, G2, G4, G6 more events, a `quota.jsonl` trend, config cleanup, panels for local-model calls
34. F12, F11, F1 the `/gateway` details, tables and pagers, probing Ollama and Gemini with tier 0
35. E3 (G) a proxy for a keyless platform without a key row

Tier 5, responsiveness:
36. N1 rest and BUGS `loadavailability-stalls-the-loop`
37. BUGS `stream-dropped-in-long-reasoning`
38. H3 rest move the pure parts of `main()` into `lib/` (prerequisite of H2, H1, J1)
39. C6 one terminal pass (net pane, live panels, pickers)
40. A5 check the wording of an automatic skip

Tier 6, agents and peers:
41. C7, C8, C9 live checks: Ollama and Gemini token counts, agents, the bridge provider
42. J7, J3, J5 delegation hygiene, non-blocking `spawn_agent`, peer updates
43. J6 a `load_skill` tool
44. J4 Claude Code as a provider (research spike first)
45. J1, J2 several conversations in one process; `ollama-repl-ctl -a NAME`

Tier 7, UI polish:
46. Theme editor steps: look at the prompt flicker and the repaint in a real terminal, a hex value in the picker, named themes, colour literals into `palette.js`, drag on a slider, confirm no cached colours
47. H2 rest, H1, H6, H7 pinned panels, net pane scrolling, verbose colouring, `/context` subcommands
48. H8, H4/H5 move helpers to qjs-modules; kitty keyboard and the line editor
49. Session browser extras, the `--resume` temp file, the first `/sessions prune 7`, the keys-help drift test, the panel-style tests a to c
50. A3 keep or move `harness.mp4`, decide on `qwen2.5-coder.json`

Tier 8, lowest leverage:
51. K2, K3, K1 bridge
52. M3 keep the docs true (continuous)

## Uncommitted and open right now

- **Theme editor lag, steps and drag** (asked 2026-12-04, DONE 2026-12-04 incl. the mouse-mode re-send every second, the rest of this entry is the record, design in `doc/ARCHITECTURE.md` "Speed and steps"; the
  multi-select task below is paused on one open question, the key repeat in the picker came first): (1) cheap redraw per
  key, the preview rebuilt after 80 ms of quiet; (2) `cellsToSgr` without `JSON.stringify`; (3) Alt/Shift/Ctrl step sizes;
  (4) drag mode while the editor is open. Open: a real terminal check (the mouse was reported not to work; click mode only
  reports presses, so drag could not work), `sgrLines` of qjs-modules costs 61 ms for 2700 cells (a cache of the parsed cells
  per entry would make the preview instant, postponed).
- **Multi-select in the pager lists (`/model health`)** (asked 2026-12-04, IN PROGRESS, decided: every way marks the rows directly,
  spec in `doc/ARCHITECTURE.md` openPager bullet "Selecting many rows"). Built in `lib/tui/pager.js`: Shift+PgUp/PgDn/Home/End,
  Ctrl+A, mouse click/Shift+click/Ctrl+click/drag, all also in a focused filter. Open: scroll while dragging past an edge, a
  "select all" entry in the context menu (it does not open in a pager), a click on a header to focus its filter.
  Postponed meanwhile: B1 re-run on a full day (after 2026-12-05 14:30) with a `--since` option for `usage-baseline.js`; the D5 live
  check after a `/restart`; the usage recording gaps (platform on failed rows, build id, test-traffic flag, exploration
  history); D7 harness-side tool-support filter; theme editor: a click on a slider should move the focus to the picker (asked, not
  decided).

- **Keyboard help and context menu** (decided 2026-12-03, design in `doc/ARCHITECTURE.md` "Keyboard help and the context menu").
  Done 2026-12-04: step 1, the table `lib/tui/keys-help.js`, `/keys` (`/shortcuts`), the README block
  checked by `tests/test-keys-help.js`, the `smoke.sh` run; step 2 task 1 (menu items in the table). In progress: nothing. Next, in order (step 2, tasks 1-3 done):
  1. DONE 2026-12-04: the rows carry `items` (`menuItems()` in `keys-help.js`), recorded in the doc.
  2. DONE 2026-12-04: the menu box, `lib/tui/menu.js` (pure) and `Tui.setOverlay` (drawing); the `qjs-modules` session
     advised keeping it here until there is a second user. Not wired to anything yet.
  3. DONE 2026-12-04: the openers (right click, `Ctrl-X m`, `Alt-M`), in `chat-repl.js`; the table has the row, the
     README block is regenerated; a menu taller than the room scrolls (window, ▲ ▼).
  4. DONE 2026-12-04: tried in tmux (120x30, 100x16, 90x20): Alt-M, a right click (raw SGR report), arrows, End, a click
     on an item (the mode changed), the window with ▲ ▼ on a short screen, the box staying on top while the likely-routes
     panel and the split pane updated, a right click over the split pane (the box moved left of it), a resize with the
     menu open. Found and fixed: End and Home in the spellings tmux sends (`ESC [ 4 ~`, `ESC [ 1 ~`, `ESC O F/H`) were
     not taken, nor `ESC O A/B`; a resize with the box up left pieces of it in the transcript. Not tried: a real
     streaming reply from a model (none reachable here), a terminal that does not report right clicks.
  5. Postponed: a drift test between the table and the base REPL's own keys (copied by hand from qjs-modules `repl.js`,
     its `commands` map) and the pager, session browser and theme editor key handlers; today only the keys that
     `chat-repl.js` binds are checked.
- **Theme editor** (design in `doc/ARCHITECTURE.md` "Theme editor"). Done and committed (`e8adf11`, 2026-12-03): `/theme`, live
  recolour, `theme.json`; the sample screen `sampleLines()` and `cellMap()`; the preview beside the list at 112 columns or
  more with the selected entry underlined; picking a colour by click or by the cell cursor (`Tab`/`p`). Next, in order:
  0. **Panel styles** (decided and built 2026-12-04, design in `doc/ARCHITECTURE.md` "Theme editor: panel styles"): panel types
     with a mode (border on the terminal background, or fill without a border) and a colour per mode; `palette.js` model,
     `look.js` `panel({ type })`, the call sites of `repl.js`, `net-pane.js`, `ip-pane.js`, the editor rows with a `[mode]`
     chip and the `m` key, the sample. Not tried: in a real terminal, with the live panels (reasoning, tool call) and the net pane
     open while flipping modes. Postponed: a text colour per type. `BORDER` is only the context menu's border now (`menu.js`);
     the sample shows it on its request panel. Open, in order (each S, 2026-12-04):
     a. `tests/test-net-pane.js`: a net card in border mode keeps its outer width and is one row taller than a filled card
        (checked by hand: 30 columns, 6 rows against 5); `legendChip` is a background in fill mode, a foreground colour in border mode.
     b. `tests/test-panel-type.js` (new, needs a tty like the sample test, skips itself when piped): `look.js` `panel({ type })`
        draws `╭` in border mode, no box and a `48;2;` background in fill mode, and an explicit `border`, `background` or `kind`
        wins over the type; find out what an unknown type draws (`panelStyle` gives `{}`, so `widgets.panel` falls back to its own defaults) and fix it to the `info` look if that is a bare box.
     c. `/theme list` shows the mode of a panel row (`[border]` / `[fill]` after the hex) and marks a changed mode with `*`
        (spec in the doc); the line moves into `themeListLine()` of `theme-editor.js` so a test covers it; README `/theme` line.
  1. Try it in a real terminal (the tests only send fake mouse reports): look for a flicker of the prompt when the map is
     built, it fires two theme-change events and `chat-repl.js` re-sets the prompt on each; if so, a quiet load. Done 2026-12-04: the prompt listener sets the prompt once per turn of the loop however many events came in; still to look at in a real terminal. (The garbled rows seen in a real terminal on 2026-12-04 were TABs in the split pane's diff, fixed in `clip()`, not the repaint.)
  2. Typing a hex value in the picker.
  3. Named themes and light backgrounds (design in the doc first).
  4. Move the colour literals into `palette.js` so they follow the theme: done 2026-12-04 for `freellm.js`, `availability.js`,
     `ip-pane.js` and `hop-line.js`; left: the ten of the strength gradient in `repl.js` (`STRENGTH_COLORS`: ten new entries would be needed, decide first), the
     `net-pane.js` card rows and route chips (`ROUTES`, the colours of the chips), `ip-pane.js` and `look.js` ones if any remain; add them to the sample so the test sees them.
  5. Follow a drag on a slider: the editor asks the TUI for mouse mode `drag` while it is open.
  6. Confirm in a long session that no module still caches a colour.
- **qjs-modules dependency**: `sgrLines`/`sgrCells` in `terminal/sgr.js` are committed and pushed there (a659e993, with the
  `qjsm.cmake` registration); a qjsm built from it is needed (`lib/tui/theme-cellmap.js`, so `smoke.sh`).
- **Loop control** (in progress 2026-11-29, design in `doc/ARCHITECTURE.md` "Loop control"): (1) the nudge only for imperative
  requests, (2) the progress stop `--max-stale`, (3) the `for_each` retry only after a tool error, (4) a stop reason line for every stop, (5) covered reads
  count as repeats. Done in `lib/agent/loop-control.js`, wired in `runToolLoop` and the `for_each` item loop. Open: fuzzy rules for `grep` and `list_directory` if such loops show up;
  an optional `done` tool for models that call tools reliably. `--max-stale` is not saved in `session.json` (like `--token-budget`).
- **Session management** (done 2026-11-26, design in `doc/ARCHITECTURE.md` "Sessions"): atomic versioned `session.json`,
  saved settings in `state.json` restored on a plain start, project-based key with legacy adoption, `/sessions`,
  `--sessions`, prune, log tag. Still open: the `--resume` temp file stays (it carries `allowPaid` and the `--no-*`
  switches); not tried in a real terminal with a model; `/sessions prune` never ran against real old sessions
  (147 `auto-*` directories exist: `/sessions prune 7` is the first use, by the user).
- **lib/ regrouped (2026-11-26)**, layout in `doc/ARCHITECTURE.md` "Layout of lib/". Installed 2026-12-04 (`bin/lib/<group>/`, `edit-check.js` and the rest current). Install gotcha: run `cmake . && cmake --install .` in **`qjs-lws/build/x86_64-linux-gnu`** (its `lws.so` links libwebsockets statically); the superbuild tree `../build/x86_64-linux-gnu/qjs-lws` has a `lws.so` that needs an uninstalled `libwebsockets.so.22` (the shared libwebsockets hides `role_ops_ws`) and breaks every `import 'lws'` once installed (happened and was repaired 2026-12-04). Old flat `bin/lib/*.js` are gone (only the groups are there); running sessions still need a `/restart`.
- **Session browser** (done 2026-11-26, design in `doc/ARCHITECTURE.md` "Session browser"): list, details, Enter/l loads, i inspects.
  Checked in tmux (scrolling, highlight, refuse own session, inspect and back, load of another session with its model and
  settings); the pure parts have `tests/test-session-browser.js`. Open: filtering by typing, delete, rename from the list;
  loading a session that another process runs is refused (a takeover would need that process's consent); a pty test of the
  screen is not automated (only tmux by hand).

## The order

### 1. Decisions and housekeeping (minutes each, mostly the user)

1. **A3** (U, S) DONE 2026-12-04: `strace.log*` and `perf.data` deleted. Left: keep or move `harness.mp4` (2.5 MB) and decide on `qwen2.5-coder.json` (qwen2.5-coder is no longer a target, see section 14).
2. **A5** (U, S) look at a real automatic skip once (the hop line, colours, a piped run) and say whether the wording is right.
3. **A2** (U, S) who takes the gateway proposals D4 to D8: the user changes freellmapi, a patch is prepared against
   `~/Sources/freellmapi`, or the harness keeps working around them. Needed before D4 to D8.
4. **A4** (U, S) DONE 2026-12-04: the installed copy is current (`/usr/local/bin/ollama-repl`, `bin/lib/<group>/`), the traced session is gone. The running session `qjs-lws` (pid 2528038) still has older code: `/restart` it.

### 2. Bugs and enablers (small, they unblock later work)

6. **N1 rest** (H, S) the availability load is cheaper (shared loads, the chain and routing tables once a minute) but still blocks the loop
   0.3 to 1 s; confirm after a restart with `/events lag` that no section is left (`loadAvailability compute`, `JSON.parse`).
7. **H3 rest** (H, S) the dialog keys of `ChatREPL#choose()` are in `lib/tui/choose-dialog.js` (2026-11-26); the rest of the wiring of
   `repl.js` is only testable inside `main()`: move the pure parts into `lib/` as they are touched; prerequisite for H1, H2, J1.
### 3. Small failover and display fixes (each with a test)

None open (D14 and D3 done 2026-12-04).

### 4. Live verification (one real session each, before building more on top)

Do the terminal pass first, then the gateway passes. Every failure becomes a `BUGS` entry; every pass removes its bullet.

20. **C6** (U/H, M) one sitting in a real terminal and tmux: net pane, `SOCKS`/`DIRECT` chips, split-pane keys, live panels, tool call
    panels, pickers and the chooser filter, `/brief save`, sync frames, the reply colour, the hop line (also settles A5), the long
    reasoning panel, Ctrl-O.
21. **C1** (H, M) provoke a 429 on a pinned model: Retry-After skips, task-type header, trail soft-skip, `/last` trail, turn repair, Done 2026-12-04: the 429 on a pinned model and the cut mid-stream (see the priority list); open: the give-up panel, E7.
    routing-health segment, early skip release, hop line, give-up panel after 3 backoffs; also a cut mid-stream (D9: kill the connection
    during a long reply, the continuation must follow the shown text) and a probe failure with status/code (E7).
22. **C2** (H, M) startup likely-routes list, `/model health` columns, `/gateway usage` key spread, persisted quota stand-in,
    dashboard success path.
23. **C3** (H, S) key restriction `/model key:ID,ID`: status mark, `/route` refusal, warning for shared platforms.
24. **C5** (H, M) a tier 0/1 sweep, the diagnosis steps, the `12k?` busy display, takeover end to end, the prompt-cache question for the fixed needles.
25. **C4** (H, M) Tor: `autoExit`, `/proxy keyless fix`, the proxy policy, the PATCH/DELETE key calls, the chips against real sockets;
    tune the 10 minute gap and the "all exhausted" rule. Feeds E4.
26. **C7** (H, M) Ollama and Gemini `onMeta` token counts and failed-request records, `OllamaClient` with `tools` and streaming
    `tool_calls`, `/brief` built by the local model.
27. **C8** (H, L) agents: `spawn_agent` with `kind`, read-only switch, a worker waiting for approval, `restart_harness`, self-edit dialog,
    `ask_user`, repeat guard, standby switch-over on a real 429/5xx, `ollama-repl-ctl monitor`.
28. **C9** (H, M) `--provider bridge`: names and context meter, standby switch-over, strength, the "/min" label, the dropped-input report.

### 5. Measured failover work (against the health baseline)

29. **B1** (H, S, needs A4 and a day of traffic) fill the "after" column of the 4.2 table: failed turns, failed hops (harness exceptions
    should be 0), time to next success, kilo share, retries, rating ties, transient verdict share, used share of verified models.

30. **B2** (H, M) 3.5 faster switch on "All models exhausted" for a pinned model (first rule done 2026-12-04, see the priority list): first list the runs with `attempt` >= 2 from the new
    rows, write the rule into `ARCHITECTURE.md` section 10, change `chatRound`, put the choice in a testable `lib/` function.
31. **B3** (H, M) 3.4 failover headroom: prefer a provider with quota left over the biggest one (a headroom term in `score()` or `pickNext`). Built 2026-12-04, see the priority list.
32. **B4** (H, S to M) 3.11 the req/day meter feeds the rating and the automatic exit decision; shares the headroom definition with B3.
33. **B5** (H/G, S) 3.10 which tokens `budget.totalUsed` counts (584M of 2.3G vs 876M); then fix the quota bar text.
34. **B6** (H, S) 4.1 leftover: repeat the 400/1500 tier 1 rerun for the base `nemotron-3.5-lightning` when it is usable.

### 6. Gateway changes (after A2; each has its evidence in `doc/GATEWAY-PROPOSALS.md`)

35. **D4** (G) kilo key spread; first check whether the three keys share one limit (two tokens belong to one user; Kilo reports no usage
    per key; needs a valid token for `usageAnalytics.getBreakdown`).
36. **D5** `blocked` false negatives: built 2026-12-04 in the harness (see the priority list); the gateway change is not made (A2).
37. **D6** (G) daily resets exposed as resets with the exact end, not `cooldown`.
38. **D7** (G) route check for tool support before counting routes.
39. **D8** (G) the invalid upstream key found by the 4.1 rerun: replace or disable it.

### 7. Proxy and exit address (after C4)

40. **E4 rest** (H, S) the address change verdict is measured (`proxy` event, kept in `events.jsonl`); what is left: after a few real address changes, adjust
    `ipLimitedPlatforms`/`clearCooldowns` to the kinds that really lifted.
44. **E5** (H, M) `/proxy keyless fix` tests a second model of a provider and turns its steps into `proxy` events.
46. **E3** (H/G, M) a keyless platform without a key row cannot get a proxy: needs the gateway to create the row; until then the pane says so.

### 8. Exploration and rating

50. **F3** (H, M) queue limited models until their `until` instead of skipping them, report them as "waiting".
51. **F6 rest** (H, S) the live refresh runs every 2 minutes with a status segment; what is left: the TCP check goes to the gateway, make it connect to the model's upstream where the gateway exposes it.
52. **F4** (H, M) decide on the explored identity: tier 0/1 no longer collect it; either re-add a cheap identity field and use it for routing, or drop the idea and the stale wording.
53. **F10** (H, M) save `/model a,b,c` and the last sweep with the session, show them in `/status`, accept a sweep list split over lines, show the request-rate window in `/model next`.
54. **F11** (H, M) one flexible column in `compactTable` tables, more selectable pagers, numeric and regex filters, mouse selection, `test-pager-select.js` under a pty in `smoke.sh`.
55. **F12** (H, M) `/gateway` details: exact day reset (needs D6), IP limits, `/model list FILTER`, narrow-terminal layout of `/gateway limited`, gateway features not exposed (fusion, cache/compress headers, profiles).
56. **F9** (H, M) a benchmark table by model family as a tie-break for strength; replace the hard-coded `MODEL_STRENGTH_PATTERNS`.
57. **F8** (H, M, after a week of data) fit the rating weights to `usage.jsonl`; add the gateway-usage evidence term; map provider rows to catalog ids.
58. **F1** (H, M, after C7) probe Ollama and Gemini with tier 0 when selected.

### 9. Events, statistics, persistence

59. **G1 rest** (H, S each) more events: learned cooldowns, rating moves of 10 or more, key quota, quota stand-in replaced, keyless fix steps, provider status changes, standby as sub-agent. (Done: key status on every availability load, `quota`/`failover`/`proxy` events kept in `events.jsonl`.)
60. **G2** (H, M) read `quota.jsonl` back (a trend for `/gateway forecast` and B4); mark the preloaded quota as stale in the status bar.
61. **G4** (H, M) config cleanup: briefs to the cache, restore the `/model` cycle position, `/rename` moves the session files, migrate old `<model>.json/.log`, debug logs out of the cwd, tests for `lib/session/session-cache.js` and the env parser.
62. **G6** (H, M) verbose panels and net-pane labels for the local-model calls (`/handoff`, `/compact`, `/handoff-model`, `/each`); cap the `/brief` panel.

### 10. Terminal UI

63. **H7** (H, S each) `/context` subcommands for `/log`, a quips switch, the "thinking:" label, in-transcript panel scroll, other Alt-PgUp/PgDn sequences, the scrollback push at start, wrapped status line, Ctrl-C while a stream flows, lws connections in `/split status`.
64. **H2 rest** (H, M) pin the exploration panels, close every tool panel on a throw (after H3 rest). Done 2026-12-04: the transcript and the pane repaint changed rows only (`doc/ARCHITECTURE.md` "Repaint rule", `tests/test-tui-repaint.js`); not yet watched in a real terminal with streaming and live panels open: a row that streams is still repainted whole by `write()`.
65. **H1** (H, M) net pane: scrolling, a fixed 90 s bar replaced by the client's timeouts, reply tails, a better request-to-socket pairing, an `explore` filter, naming the key, short subjects for handoff prompts.
66. **H6** (H, M) verbose colouring: per-language highlighting, `/last` and plain `--verbose` lines, diff view of edit calls, panel history limit, Ctrl-O in plain mode.
67. **H8** (Q, M) move `piped`, `termWidth`, `wrapHanging`, `Pager`, `colorJson`, `MarkdownStream` to qjs-modules `terminal`; check the installed qjsm has the faster width functions.
    - Decided 2026-11-26: `lib/tui/shared-spinner.js` stays here, it is not moved to qjs-modules.
68. **H4, H5** (H, L each) kitty keyboard and focus events; the line editor (`terminal.LineEditor` vs turning `showColors` on). Decide on the editor first; both need a kitty terminal to check.

### 11. Files, context, compaction

69. **I1** (H, S each) attachment limits as an option and command, a 100 KB allowance for named files, absolute paths under an extra root; a `/noattach` or a leading `!` prefix (the quoted-prose glob is done 2026-12-04).
71. **I3** (H, M) compaction accuracy: real token counts as the trigger, a gateway model as summarizer, pinned skills, gentler cuts of a single long turn.
72. **I4** (H, M) takeover: abort an expensive in-flight request, hold sub-agents too.
73. **I5** (H, M) a handoff-aware prompt budget for duck (16000 characters); `tools: false` in `/v1/models` so the repl switches to `--no-tools` by itself.
74. **I6** (H, M, needs live runs) a periodic tool-use reminder, an "already shown" set, cached directory reads, show the `.so` project guess to the model, verify the shorter system prompt on a gateway model.

### 12. Agents, peers, providers

75. **J7** (H, S) delegation hygiene: one file or a lock per delegated task, review the diff before the next dispatch, the brief wording for other projects.
76. **J3** (H, M) non-blocking `spawn_agent` with a notification and a list of running agents; the first step toward J1.
77. **J5** (H, M) peers: update a worker's mode on `/mode`, cancel a peer task, tell the primary the candidate models, an automatic check of delegate output, N waiting `qjsm` processes after N restarts.
78. **J6** (H, M) a `load_skill` tool, skills in the system prompt, plugin skills and `allowed-tools`.
79. **J1** (H, L, after H3 and J3) several conversations in one process (an `Agent` class, per-agent state, an agent list in the TUI).
80. **J2** (H, M, after J1) `ollama-repl-ctl -a NAME` and a `multi` NDJSON mode.
81. **J4** (H, L, research first) Claude Code as a provider through headless `claude -p` stream-json; verify `--resume` with stream-json and Agent SDK attach first. Proposed 2026-12-03, not agreed or started: a throwaway spike that spawns `claude -p --input-format stream-json --output-format stream-json`, two turns with `--resume`, prints the events; then choose between a pure-model provider (Claude's tools off, ollama-repl's tool format) and a front-end over Claude's own loop. Never read the subscription's OAuth token out of `~/.claude/`.

### 13. Bridge (when chat-bridge work resumes)

82. **K2** (H, S) start the browser or print it clearly, no stray bridge child after a hard kill, a `--new-tabs` option.
83. **K3** (H, S) a strength table for the bridge sites; the standby switch-over for a bridge (after C9).
84. **K1** (H, L) the backend interface: `lib/gateway.js` with freellmapi and bridge backends, and chat-bridge serving the metadata.
85. **K4** (H, S) the bridge now names the chats it creates (`cb-xxxxxx <session>`, `examples/chat-bridge/README.md` "Naming the chats", `GET /v1/chats`):
    show the designator of the session's chat in `/status`, and look the chat up by session after a restart of the bridge (the bridge
    does not keep a chat's history across a restart yet, so a reopened chat is not continued; decide where that history lives first).

### 14. Coding quality of the models (need a model to test against)

Decided 2026-12-04: the local Ollama models (only the small ones: `gemma4:e4b`, `qwen3.5:9b`, `qwen3:4b-instruct`; the 13 to 18 GB models in `ollama list` are not used) are used only to write the summaries of compaction and handoff, never as the coding model; `qwen2.5-coder` is not installed and not a target. Coding quality is judged on the gateway models. L5 is dropped.

86. **L6** (H, S) re-test piped input at `ask_user` and `[y/N]` (the 90 s timeout at EOF).
89. **L3** (H, S) `think` per round, Gemini `thinkingLevel`, longer retries on a busy 503, several `for_each` items per request.
90. **L4** (H, M) a rename across files (grep, `for_each(files)`, build step).
91. **L7** (H, S) the comment task on other providers; check the free tiers at the provider.
92. **M1** (H, S, needs a model) re-run the binding demo and record the result in the README demo section.

### 15. Continuous

- **M3** keep the docs true: `README.md` and `/help` agree; a new slash command touches the six places of `ARCHITECTURE.md` section 16; update this file and the plan when a task closes.

