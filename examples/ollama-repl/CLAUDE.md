# CLAUDE.md (examples/ollama-repl)

The rules of `/home/roman/Sources/quickjs/qjs-lws/CLAUDE.md` apply here: the four behavioural guidelines, the BUGS
format, running scripts with qjsm, option-object casing, the ChangeLog format, "Record design decisions BEFORE
implementing them", and the git rules (no `Co-Authored-By` or `Claude-Session` trailers, stage files by name). Claude
Code loads that file by itself when it works under this directory, so it is referenced here, not repeated. What follows
is what is added for ollama-repl; where the two differ, this file wins inside `examples/ollama-repl/`.

ollama-repl keeps its own `ChangeLog`, `BUGS` and `TODO.md` in this directory (the root ones do not take its changes),
and its design in `doc/ARCHITECTURE.md`, the plan in `doc/PLAN.md`.

## Comments

Short and readable, a shape the eye takes in, not a block of prose. Applies to every comment you write or rewrite;
comments you are not otherwise touching stay as they are (Surgical Changes), and most existing ones are JSDoc
(`/** ... @param ... */`), which stays valid.

- Starts lowercase, unless the first word is an identifier that starts with an uppercase letter. Later sentences are
  fragments or follow after `;`.
- 75 columns at most, measured after the leading ` * ` or `/* `.
- A comment on behaviour is 4 lines at most; more than that is restructured: a one-line summary, then a short list
  or a table, never an unbroken paragraph. Object members get 1-2 lines on the member.
- A function's first line says what it does in plain words; after two lines a reader who has not seen the code can
  say what goes in and what comes out.
- State the current rule and, if not obvious, the one reason it has to be so. No "used to X / now Y", no references to
  `TODO.md`, issue names or "confirmed via repro X": that belongs in the commit message.
- Show instead of telling: a literal, an expression or a before/after pair beats a sentence. One concrete input and
  its result beats a description of the shape.
- One comment per function, never one block shared by several.
- Parameters, one per line, as aligned columns, with a blank ` *` line before and after:

  ```js
  /* one-line summary of what the function does.
   *
   *   Array   items  what this argument is / controls
   *   number  x, y   where it opens, screen pixels
   *
   *   returns  what the return value means
   */
  ```

- Multi-line code inside a comment is fenced with ```js on its own comment line; a one-line snippet stays in
  single backticks.
- A function, class or object that other files use gets a header block at its declaration, in JS terms: `Name: what it
  is`, then the usage as a fenced example, then arguments and result as columns, then what it throws. See
  `applyProviderBlocks` in `lib/gateway/provider-blocks.js` for the size to aim for.

## Track detours in TODO.md

The global rule "Track detours" applies. Here the task list is `TODO.md` in this directory: put the entries at the top
of "Uncommitted and open right now", mark the one in progress, and say what is postponed. Update them as they close.

## Conventions

- ChangeLog: every change of the harness (`repl.js`, `ctl.js`, `smoke.sh`, `usage-baseline.js`, `lib/`, `tests/`, `doc/`,
  `README.md`, `BUGS`, `TODO.md`) goes in `ChangeLog` here, in the same task, newest entry first, GNU format as in the
  root `CLAUDE.md` (a header per day and author, a TAB before each `* file (function):`, 75 columns). Leave committing
  to the user unless asked. Changes to the sibling `examples/chat-bridge/` are not logged here.
- Developer primer: `doc/ARCHITECTURE.md` is it (overview, source map, wiring, gotchas, tests). Update it in the same
  task as a significant change: a new or moved file in the source map, a new layer rule or wiring pattern, a gotcha you
  hit, a change to how tests or the install run. Keep it in descending order of importance and short. The decision
  goes in before the code (root rule).
- Tests: `qjsm tests/test-NAME.js`; a test that needs a terminal says so and is run as
  `script -qec "qjsm tests/test-NAME.js" /dev/null`. A change is not done until the tests that touch it pass; a new
  behaviour gets a test.
- After a change under `lib/` or `repl.js` that a running session should get: run `cmake . && cmake --install .` in
  `qjs-lws/build/x86_64-linux-gnu` (not in the superbuild tree, see `TODO.md`), then `/restart` the session. A
  running session keeps the code it started with.
- Keyboard table: a new or changed key goes in `lib/tui/keys-help.js` (`KEY_SECTIONS`); the README block is made from
  it (`UPDATE=1 qjsm tests/test-keys-help.js`). A new slash command also goes in `HELP_TEXT`, `HELP_SECTIONS` and the
  README (`doc/ARCHITECTURE.md`, "how to add a command").
- Keep answers short. The language rule of the global `CLAUDE.md` stays (reply in the language of the prompt).
- Prompts: append every prompt that carries a requirement or decision (not "continue" or one-word answers) to
  `PROMPTS.md` in this directory, newest last, at the start of the turn. Header `## YYYY-MM-DD HH:MM - <dev>`, then
  the prompt verbatim as a `>` quote, secrets replaced by `[redacted]`. Same format as
  `~/Sources/one-time-pad/PROMPTS.md`.
