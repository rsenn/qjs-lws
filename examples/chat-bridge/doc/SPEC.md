# chat-bridge: specification

## Specification

### HTTP endpoints

| method, path | behaviour |
|---|---|
| `GET /v1/models` | one entry per active site, `owned_by: "chat-bridge"`, in the shape of a freellmapi entry: `name`, `context_window` and `context_length` (only where the window is known), `execution_status` (`ready`, `exhausted` on cooldown, `needsKey` when the billing guard or a login blocks it), `supported_parameters`, `capabilities` (`tools`, `vision`, `reasoning`, `stream`), plus `available`, `billing`, `max_prompt_chars` and, while unavailable, `unavailable` (kind) and `resets_at` |
| `GET /v1/tabs` | the tracked tabs: target, site, session, chat url, owning bridge (`alive`) |
| `GET /v1/usage` | the month's ledger as a freellmapi gateway shapes it (`object: "usage"`, `requests`, `tokens` estimated, `byPlatform` per site, `resetsAt`), plus `source: "chat-bridge"` |
| `GET /v1/providers` | health per site: `status` (`healthy`, `rate_limited`, `logged_out`, `billing_guard`), `keys: 1`, `resume_at`, `requests_remaining_pct` (once a budget is learned), `last_error`, `tabs`, `median_ms`, `success_rate`; `counts` per status |
| `GET /v1/quota-forecast` | a pool per site whose budget was learned (limit, used, remaining, `reset_at`, `low_balance`) |
| `GET /v1/health` | `{ status: "ok", source: "chat-bridge", ready: N, browser }`, see [The browser](USAGE.md#the-browser) |
| `POST /v1/browser` | start the bridge's browser ahead of the first request, body `{ headless }`, answers `{ cdp: "host:port", ... }`, see [Starting it ahead](USAGE.md#starting-it-ahead-post-v1browser) |
| `GET /v1/chats`, `/v1/conversations...` | the recorded chats, see [Cached chats and conversations](DESIGN.md#cached-chats-and-conversations-decided-2026-12-25) |
| `POST /v1/chat/completions` | OpenAI chat completion; `messages`, `model`, `stream`, `tools`, `max_tokens` (four characters a token, `finish_reason: length`) and `stop` (up to the first match) are honoured. A reply still growing at the timeout of a chat that is not strict is `finish_reason: length` with `chat_bridge.complete: false`. `model` is `auto[:axis]`, a site name or `site/model` (split at the first `/`; sites with a `pick` entry only; no substring guessing: an unknown name is a 404 `model_not_found`). Headers `x-chat-bridge-timeout` / `x-chat-bridge-idle` (seconds) override the site's and the bridge's |
| `POST /v1/check` | selector self-test: body `{ "site": "name" or ["a","b"] }`, default every site; one real prompt each (a message of the quota), result `{ site, ok, stage: input\|send\|reply\|done, ms, error }`, kept as `check` in `/v1/providers`. A failed check makes the site `invalid` for an hour (left out of auto routing) until a request works again. CLI: `chat-bridge.js check [site...]` calls the running bridge |

### Tool call formats

Tool calling is emulated (web chats have none): the first prompt of a chat
lists the tools and says how to call them, and the calls are read back out of
the reply text. Two formats, decided 2026-12-10:

- `json` (default): a fenced block holding `{"name":..,"arguments":{..}}`.
- `xml`: `<tool_call><function=NAME><parameter=KEY>VALUE</parameter>..
  </function></tool_call>`, the format Qwen3-Coder models are trained on. Needs
  no JSON escaping, which is where weaker models break on multi-line
  arguments (`write_file`, `run_command`). A value is a string, coerced by the
  tool's schema type (number, boolean, object and array as JSON).

DeepSeek's own markup (`<｜DSML｜invoke name="..">`, see
[doc/DEEPSEEK-TOOLCALL.md](DEEPSEEK-TOOLCALL.md)) is read too, as some replies carry it instead of
what was asked for. It is never asked for, and a bare `<invoke>` without the
`DSML` mark is not a call.

The parser (`extractCalls()`) accepts both whatever was asked, because a model
that ignores the request falls back to its trained format; a missing
`</tool_call>` or `</parameter>` is tolerated, a call to an unknown tool or
without its required arguments is dropped. What is *asked* for follows the
site's `toolFormat` (default `json`; set it in the `CHAT_BRIDGE_SITES` file like any site key), the request header
`x-chat-bridge-tool-format: json|xml` beats it. The preamble, the end-of-prompt
reminder and replayed calls of earlier turns (`line()`) use the asked format;
matching of a request against a chat's history does not depend on it.

### File blocks (decided 2026-12-27)

A file or a patch inside JSON is one long escaped string in the web chat. A site
with `fileBlocks: true` (today `deepseek`) is also told to write them as code
blocks, which the page highlights and offers to copy or download:

````
WRITE_FILE: `src/midi.c`
```c
whole content of a new file
```
END_FILE

PATCH_FILE: `src/midi.c`
```diff
@@
 context
-old line
+new line
```
END_FILE
````

| Block | Becomes |
|---|---|
| `WRITE_FILE:` | `write_file {path, content}` (or `create_file`), content ends with a newline |
| `PATCH_FILE:` | `edit_file {path, old_string, new_string}`; several hunks: `edits` if the schema has it, else a call per hunk |

- offered and read only when the request has such a tool, with its parameter
  names; JSON calls keep working
- the closing fence followed by `END_FILE` ends a block, so inner fences are
  content; without it (a cut off reply) nothing from the header on is run
- `@@` line numbers are ignored; a hunk without old lines, or a patch without
  hunks, gives an empty `old_string`, which `edit_file` refuses, so the model
  hears about it
- the parser reads blocks on every site; only the asking is per site

### Selftest

`selftest.js` (`qjsm selftest.js [--port 8089] [--stages chat,tools,image,audio,file]
[--force] [site...]`) round-trips real prompts through the running bridge, one
site at a time, and prints one line per site and stage. Each stage costs
messages of the site's quota, so it is opt-in per stage and pay-as-you-go
sites are skipped unless the bridge runs with `--allow-paid`.

- **chat**: turn 1 tells a random word, turn 2 (the full conversation, as a
  harness sends it) asks for it. Passes when the reply holds the word *and*
  `/v1/chats` shows at most one new chat for the site: the second turn stayed
  in the same chat instead of replaying into a new one.
- **tools**: one tool request per format (`json`, `xml`, through the header),
  then the tool result round. Passes a format when the reply is a `tool_calls`
  with the right arguments and the final answer holds the tool's value.
  Reports which format worked; the suggested `toolFormat` is the first that
  passed.
- **image**: a generated solid-colour PNG, asked for its colour.
- **audio**: speech of a random word made with `espeak-ng` or `espeak` (the
  stage is skipped without one), asked to repeat the word. Result is split in
  `accepted` (the upload went through, no refusal) and `understood`.
- `--force` sends the header `x-chat-bridge-force: 1`: sites whose
  `capabilities` say no tools or no vision are tried anyway, and the report
  says what the entry should be. Without it they are `skip (capabilities)`.

Exit code 0 when every stage that ran passed. The report ends with a
suggested `capabilities`/`toolFormat` entry per site; nothing is written.

### Attachments (images, audio, files)

Decision (recorded before the code, see attachments.js):

- A message `content` array may carry `image_url` (`url` is a `data:` URL or
  http(s)), `input_audio` (`data` base64, `format`) and `file` (`file_data`
  data URL, `filename`) parts. The text parts still become the prompt as before.
- The parts of the messages that are sent to the page (only the new turn when
  the chat continues, else every message of the flattened transcript) are
  put into the page's file input before the prompt is typed. No temp files and
  no local path: a `File` is built in the page from the base64 data and the
  input gets it through a `DataTransfer` plus `input`/`change` events, so
  it also works with a browser on another host (`--host`).
- Of the inputs the selector finds, each file goes to the first one whose
  `accept` takes it (Gemini has one for photos and others for documents); a
  file none takes is refused (`not_accepted`).
- The input is the site's `attach` selector (default `input[type=file]`).
  `attachOpen` (optional, a selector or a list of them) is clicked first, in
  order, with pointer events: some sites create the input only then, and qwen
  takes a file only after "Upload attachment" was picked in its mode menu
  (without it the input is emptied and nothing uploads).
- A site with `attached: { card, busy, remove }` has its upload checked: one
  new `card` per file and none matching or holding `busy`, within 60 s plus
  10 s per MB (or `seconds`). Else the prompt is not typed, the new cards are removed and the
  request fails with `prompt_not_accepted`, so a reply never answers without
  its file. A page that is still loading drops files without a word (gemini), so
  as long as no card at all has appeared the files are set again every 5 s.
  `busy` also matches a failed upload (kimi). Entries: qwen, gemini, kimi,
  chatgpt, duck, deepai; the rest wait a fixed time.
- Each kind of attachment has its own capability: `vision` images, `audio`
  audio, `files` everything else (documents). A site may take only some of
  them; a kind is switched on where its selftest stage passed. A request with a
  kind the site does not take is a 400 `invalid_request_error` (code
  `attachments_not_supported`), never silently dropped. With `model: auto` it
  is only routed to a site that takes every kind in it.
- At most 5 attachments and 20 MB of data per request, else 400.
- Open: `attached` for deepseek and openrouter (no logged in page
  to look at); without it the pause is 1.5 s plus 0.5 s per MB.

### Code blocks of a reply

A code block is read from the markdown token the page's renderer keeps with it
(React props of the `pre`, `{ type: 'code', lang, text }`), where there is one,
else from its text. qwen draws code with an editor, whose text holds the
language label and line numbers and may leave lines out.

Everything else returns 404. Fields that are accepted and ignored:
`temperature`, `top_p`, `response_format`, … (a web
chat offers no such knobs).

`usage` is an estimate: characters / 4 of the prompt really typed into the
site and of the reply, with `estimated: true` (the streamed answer carries it
in a last chunk with an empty `choices`). Every completion answer from a
known site has the headers `x-routed-via: SITE/default`, `x-request-id` (the
`chatcmpl-` id) and `x-response-ms` (time until the answer was complete) and
`x-chat-bridge-context` (`continued`: the open chat held the start of the
conversation and only the new turn was typed; `replayed`: the whole
conversation was typed into a fresh chat).

Errors: bad JSON → 400, no messages → 400, tab/site problems → 502, no reply
before `--timeout` → 504, site refusals as in [Refusals](DESIGN.md#refusals).

### Routing: auto and auto:AXIS

`model: "auto"` (and `auto:smart|fast|reliable|cheap|balanced`) lets the
bridge pick the site, like a freellmapi gateway. It takes the ready sites
(not on cooldown, not logged out, not billing-guarded; only tool-capable ones
when the request has `tools`; never one with `"auto": false`) and orders them
by a score of what it measured (reliability: the share of good answers, with a
prior; speed: the median latency) and the static `rank` of the site (the
verdicts of [doc/PROVIDERS.md](PROVIDERS.md), 1 best). The axis sets the weights; `cheap`
prefers the site used least this month, so the free quotas wear evenly.

When the chosen site refuses before any reply text (a limit, a login, a prompt
it does not take, a timeout, a missing tab), the request goes to the next one
and the conversation is replayed there as one transcript, at most `--max-replay`
characters (default 60000; longer is a 400 `context_length_exceeded`, not a
truncated chat). A streamed answer that already began cannot move. The
answer carries `x-routed-via`, `x-fallback-attempts` and `x-fallback-trail`
(`alpha/default key1: rate_limit; ...`). When every site fails the error is
the gateway's: `All models rate-limited after N attempts. Soonest cooldown
reset ~Ns. Attempt trail: ...` (429 `routing_exhausted`, with Retry-After), or
`All models exhausted: no site can serve this request right now` when none
was left to try, so a client that reads those messages (the harness's `/model
skip`) works unchanged. A conversation (`x-session-id`, or
`x-chat-bridge-conversation`) stays on the site that answered it while that
site is ready.

### Counters, learned budgets and the state file

The bridge counts per site and per month: requests, successes, refusals by
kind, prompt and reply characters (tokens are characters / 4, estimated),
the latency of the last 20 answers and the last error. A site's **budget**
is learned, not configured: when it refuses with a limit, the messages sent
since its previous limit are recorded as its budget and the notice's time as
its window. From then on completions carry `x-ratelimit-limit`,
`x-ratelimit-remaining` and `x-ratelimit-reset` (an estimate: the window the
last notice named, else a day) and `/v1/quota-forecast` lists the pool. A
fresh install knows no budget until a site has refused once.

Counters, learned budgets and the running cooldowns are written to
`$CHAT_BRIDGE_STATE` (default `~/.cache/chat-bridge/state.json`) after every
request, so a restart forgets neither the limits nor a cooldown. A new month
resets the counters and keeps the learned budgets. `GET /v1/limits` lists
the learned limits and, for a site that tells who is signed in, `login` and `logins`; a quota 429 then carries
`login` and `reset_at` (PLANNER.md, "Logins"). The ollama-repl harness
recognizes a bridge by `source: "chat-bridge"` in `/v1/usage` and reads these
endpoints like a gateway's: `/gateway usage|providers|forecast|limits|limited|models`,
`/model list` (sites with their cooldowns and return times), `/standby` and
delegation discovery (sites with `tools: false` are left out). It has no
dashboard, `/route`, `/proxy` or sticky sessions.

### Site table entry

    name: {
      host,   // hostname of the chat page, used to match open tabs
      home,   // URL that opens a fresh chat
      input,  // selector of the prompt box (first visible match)
      reply,  // selector of the assistant messages (last match is read)
      billing, // 'free' (default) or 'metered', see Billing guard
      rank,   // optional: preference for auto routing, 1 best
      auto,   // optional: false keeps the site out of auto routing
      name,   // optional: display name in /v1/models (default: the key)
      context, // optional: window in tokens, null when unknown (never guessed)
      capabilities, // optional: { tools, vision, reasoning, stream }, default tools and stream true
      skip,   // optional: why the site was looked at and not adopted
      timeout, idle, // optional: seconds, this site's own overall and idle time (default: --timeout, --idle)
      models, // optional: model names listed in /v1/models as site/model
      pick,   // optional: how site/model selects a model: { url: 'https://host/chat?model={model}' }
              // or { open: selector of the model menu button, option: selector of its entries } (clicked by text:
              // the entry with exactly that text, else the first containing it)
              // and default: the model picked for the plain site name
              // press: pointer event that opens a menu click() does not, e.g. 'pointerdown'
      ready,  // optional: part of a request's address, waited for before typing
      reset,  // optional: a script run in a fresh chat for a known start state
      sendFailed, // optional: text the page shows when it could not send the prompt
      attach, attachOpen, // optional: file input selector (default input[type=file]), button to click first, see Attachments
    }

`ready` (optional) is part of the address of a request the page makes once it
has started: nothing is typed before that request is done, or 20 s have passed.
qwen draws its input at once but drops a prompt sent from it in the first
moments, without an error.

`sendFailed` (optional) is text the page shows when it could not send a prompt
(deepseek: "Send failed. Try again later."). New on the page with no reply, it
ends the request with `prompt_not_accepted` and `prompt_sent: false` instead of
running into the reply timeout.

`input` is waited for (up to 20 s) before typing; "input field not found,
selector outdated?" means the site changed its markup. An input that has
emptied again is how the bridge knows the page took the prompt: Enter is
repeated up to four times until it does.

### Concurrency

One prompt at a time per tab (a promise chain per `Chat`); parallel requests
use parallel tabs up to `--max` per site, extra requests wait for a release.
