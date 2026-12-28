# Basic logging in serve mode: plan (2026-12-28, not built yet)

First stage of "Verbose logging in serve mode" in [DESIGN.md](DESIGN.md): one line per event, so a run can be
followed afterwards (which request, which tab, which chat, where it failed). The full trace (CDP traffic, state
files, reply polling) comes later.

## Rules (proposed)

- `--verbose` turns it on, `--log FILE` appends to FILE and implies `--verbose`. Without them nothing changes.
- Lines go to stderr or FILE: `2026-12-28T10:15:02.123Z chat <tab> <session> opened url=...`.
  Categories: `route`, `tab`, `chat`, `send`, `reply`, `error`.
- Never logged: headers, bodies and stream chunks of the client's HTTP connection (DESIGN.md), and the text of
  prompts and replies. Lengths are logged instead.
- Logging never fails a request.

Open: whether these defaults are right.

## Anchors

`file:class:method`, `file::function` for a top-level one, `/name` for a function inside it. Class and method
stay valid when a class moves to its own file. `B` = `chat-bridge.js`.

## Tasks

Each is one commit and leaves the tests passing. T1 and T2 first, the rest in any order.

| task | anchors | log | done when |
|---|---|---|---|
| T1 logger | `log.js::log`, `log.js::setLog`, `test-log.js`, `CMakeLists.txt` install list, `INDEX.md` | nothing yet: line format, categories, no-op while off | `qjsm test-log.js` passes |
| T2 options | `B::parseArgs`, `B::main`, `doc/USAGE.md` | start line: version of the browser, port, profile | `serve --log FILE` writes the start line |
| T3 routing | `B:Bridge:route`, `B:Bridge:refused`, `B:Bridge:retire` | `route`: model asked, site chosen, why another was skipped, cooldown set | a refused site shows the fallback in the log |
| T4 tabs | `B:Bridge:acquireSession`, `B:Bridge:acquire`, `B:Bridge:#open`, `B:Bridge:track`, `B:Bridge:release`, `B:Bridge:closeTab` | `tab`: target id, session, claimed / opened / recorded / released / closed | one request shows claim and release with the same target |
| T5 chats | `B:Chat:newChat`, `B:Chat:openChat`, `B:Chat:rename`, `B:Chat:abandon`, `B::recordChat` | `chat`: new, opened, renamed or why not, abandoned, recorded id and url | a session's first request shows new and recorded |
| T6 typing | `B:Chat:#ask`, `B:Chat:clearInput`, `B:Chat:attach` | `send`: prompt length, files, sent or why not | the line has the length and no prompt text |
| T7 reply | `B:Chat:#reply`, `B:Chat:refusal`, `B:Chat:interrupt` | `reply`: done, timeout, refused or interrupted, length, ms | a timeout run logs `timeout` |
| T8 errors | `B::completions/attempt/failed`, and the `catch` blocks that print with `console.log` (`B:Bridge:track`, `B::completions/attempt`) | `error`: code, phase, message, session, tab | every error response has one `error` line |
| T9 test | `test/bind.sh` | checks for T3 to T8 on one `--log` file, and that a marker typed as prompt is not in it | `bash test/bind.sh` passes |
