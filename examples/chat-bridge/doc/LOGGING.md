# Basic logging in serve mode (2026-12-28)

First stage of "Verbose logging in serve mode" in [DESIGN.md](DESIGN.md): one line per event, so a run can be
followed afterwards (which request, which tab, which chat, where it failed). The full trace (CDP traffic, state
files, reply polling) comes later.

## Rules (proposed)

- `serve` always logs, by default to `~/.cache/chat-bridge/bridge.log` (mode 600, appended, not rotated).
  `--log FILE` names another file; `--verbose` alone writes to stderr instead. A default file that cannot be opened
  only warns, a named one fails the start. Decided 2026-12-28: a bridge started by a parent has nowhere else to
  leave a trace.
- Every other command logs to stderr, so stdout stays the command's own output, and writes a file only with
  `--log FILE`. Only `serve` writes `bridge.log` by itself (decided 2026-12-28).
- Lines go to stderr or FILE: `10:15:02.123 tab claimed target=A1 site=qwen session=phalanx`: local time,
  category, event, `key=value` pairs. A `---- 2026-12-28 ----` line gives the date (at start and when it changes).
  Categories: `route`, `tab`, `chat`, `send`, `reply`, `error`, `http`, `cdp`.
- A payload goes below its event, indented by 4, with real newlines: nothing is escaped, and `grep -v '^ '` leaves
  the events. Blocks are never cut, with or without `--verbose`.
- `http` events hold the client's HTTP traffic (`http-log.js`): `#N > METHOD path size` (request), `#N < status ms`
  (reply), `#N ~` (stream chunk). Chat messages and chunks are shown as `[role]` and `| text`, other JSON
  pretty-printed. Headers that say nothing (`host`, `connection`, `authorization`, ...) are left out, `cookie` and
  `x-api-key` are masked.
- `cdp` events hold the DevTools traffic (`cdp.js`): `#N > method` with the params, `#N < ok|err|unsent`, `drop`,
  `close`, each with `target=`. In the log only with `--verbose` (an open inspector page also sees them, doc/INSPECT.md) (decided 2026-12-29): the params hold the prompt, and reply
  polling would flood the log.
- Without `--verbose`, no category but `http` holds the text of prompts or replies. Lengths are logged instead.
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

## Implementation

The bridge runs on `qjsm`; `log.js` uses only what `node` and `bun` also have: `fs` and `process`, never `std` or
`os`. Checked on 2026-12-28: the module below gives the same output on qjsm, node, bun and deno.

### `log.js`

```js
/* log.js: one line per event of the running bridge, off until setLog() turns it on */
import fs from 'fs';
import process from 'process';

export const CATEGORIES = ['route', 'tab', 'chat', 'send', 'reply', 'error'];

let fd = null; /* null = off, 2 = stderr */

/* opens the destination. throws if FILE cannot be opened, so a wrong path shows at start */
export function setLog({ verbose = false, file = null } = {}) {
  if(fd !== null && fd !== 2) fs.closeSync(fd);
  /* numeric flags: with 'a', qjsm ignores the mode */
  const { O_WRONLY, O_CREAT, O_APPEND } = fs.constants;
  fd = file ? fs.openSync(file, O_WRONLY | O_CREAT | O_APPEND, 0o600) : verbose ? 2 : null;
}

export const logging = () => fd !== null;

/* a value as one word: quoted when it holds a blank, a quote, = or is empty */
const word = v => (/^[^\s"=]+$/.test(String(v)) ? String(v) : JSON.stringify(String(v)));

export function formatLine(time, category, event, fields = {}) {
  let s = `${time.toISOString()} ${category} ${word(event)}`;
  for(const [k, v] of Object.entries(fields)) if(v !== undefined && v !== null) s += ` ${k}=${word(v)}`;
  return s + '\n';
}

export function log(category, event, fields) {
  if(fd === null) return;
  try {
    const line = formatLine(new Date(), category, event, fields);
    if(fd === 2) process.stderr.write(line);
    else fs.writeSync(fd, line);
  } catch(e) {}
}
```

Limits of `fs` on the installed qjsm, which the module works around:

- no `appendFileSync`, `rmSync`, `chmodSync`
- `openSync(file, 'a', 0o600)` ignores the mode (the file became 0664); the numeric flags keep it

An existing FILE keeps its mode. `process.stderr.write` is used, not `console.error`, since older qjsm builds send
that to stdout. Writes are synchronous, so the last lines survive a crash.

### `test-log.js`

Off: no file is made. On: `formatLine()` with a fixed time (quoting of blanks, `=`, newlines, omitted `null`),
two `setLog()` calls append to one file, mode 600, a path in a missing directory throws. Compare without the time
column. Clean up with `existsSync` and `unlinkSync`.

### T2: options

In `parseArgs()`, next to the other flags:

```js
    if(argv[i] == '--verbose') {
      o.verbose = true;
      continue;
    }
    if(argv[i] == '--log') {
      o.log = argv[++i];
      continue;
    }
```

In `main()`, first thing under `cmd == 'serve'`: `setLog({ verbose: o.verbose || !!o.log, file: o.log })`.

### Call sites

`session` is `chat.session` or `ctx.label`, `tab` is `chat.targetId`. Lengths only, never text.

| anchor | where | call |
|---|---|---|
| `B:Bridge:route` | before `return` | `log('route', 'order', { axis, session, sites: order.join(',') })` |
| `B:Bridge:refused` | end | `log('route', 'refused', { site: name, kind: err.kind, retry: err.retry })` |
| `B:Bridge:retire` | per tab | `log('tab', 'retired', { site: name, target: c.targetId, busy: c.busy })` |
| `B:Bridge:acquireSession` | after the tab is picked | `log('tab', 'claimed', { site: name, session, target: chat.targetId, how })`, `how` = `pool`, `recorded` or `new` |
| `B:Bridge:acquireSession`, `B:Bridge:acquire` | before waiting on `waiters` | `log('tab', 'waiting', { site: name, session })` |
| `B:Bridge:#open` | after the tab exists | `log('tab', 'opened', { target: chat.targetId })` |
| `B:Bridge:track` | after `saveTab` | `log('tab', 'recorded', { target: chat.targetId, site: name, session: chat.session, url: href })` |
| `B:Bridge:release`, `B:Bridge:closeTab` | start | `log('tab', 'released', ...)`, `log('tab', 'closed', ...)` |
| `B:Chat:newChat` | inside the `if` | `log('chat', 'new', { tab: this.targetId, model })` |
| `B:Chat:openChat` | before `return` | `log('chat', 'opened', { tab: this.targetId, url: href })` |
| `B:Chat:rename` | at each result | `log('chat', 'renamed', { title, ok, why })` |
| `B:Chat:abandon` | start | `log('chat', 'abandoned', { tab: this.targetId })` |
| `B::recordChat` | before `return` | `log('chat', 'recorded', { site: name, id: recordId(rec), url: href })` |
| `B:Chat:#ask` | where `sent` is set; on each early throw | `log('send', 'typed', { tab: this.targetId, length: prompt.length })` |
| `B:Chat:#reply` | each way out | `log('reply', 'done' or 'timeout' or 'interrupted', { tab: this.targetId, length, ms })` |
| `B:Chat:refusal` | each `return new SiteRefusal` | `log('reply', 'refused', { kind })` |
| `B::completions/attempt/failed` | start | `log('error', e.code ?? e.kind ?? 'error', { phase: e.phase, message: e.message, session: ctx.label, tab: chat?.targetId })` |

A site's refusal line or an error `message` can quote page text. That is accepted: it is the site's notice, not the
conversation.
