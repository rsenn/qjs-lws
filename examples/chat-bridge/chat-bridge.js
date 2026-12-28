#!/usr/bin/env qjsm
/**
 * chat-bridge - drive a chatbot web page in a real browser over CDP, from
 * the command line or as an OpenAI-compatible HTTP endpoint.
 *
 * Usage: qjsm chat-bridge.js [options] serve            OpenAI-style server
 *        qjsm chat-bridge.js CHAT send "prompt"         type, submit, print
 *        qjsm chat-bridge.js CHAT read [N|A-B]          print latest reply, the last N or a range
 *        qjsm chat-bridge.js CHAT eval "expr"           raw Runtime.evaluate
 *        CHAT is --id NAME or --url URL
 *        qjsm chat-bridge.js list                       list page tabs
 *
 * Options: --site NAME (deepseek|qwen|gemini|kimi|chatgpt|duck|deepai|openrouter|mistral, the site of --id)
 *   --profile DIR (the bridge's own browser, ~/.chat-bridge-profile, or
 *   CHAT_BRIDGE_PROFILE)  --port N (its CDP port if it has to be started, 9222,
 *   or the next free one)  --attach (use the browser on --host:--port as it
 *   is)  --host H (CDP, 127.0.0.1)  --clock FILE (tests: the time for cooldowns,
 *   unix seconds)  --listen N (serve,
 *   8089, 0 = any free port)  --max N (serve: chat tabs per site, 3)  --idle SEC (reply
 *   unchanged this long = done, 2.5)  --timeout SEC (180)
 *   --allow-paid (serve: also use pay-as-you-go sites such as openrouter,
 *   refused by default; or CHAT_BRIDGE_ALLOW_PAID=1)
 *   --new-tabs (serve: always create tabs with Target.createTarget; by default
 *   blank tabs that are already open are navigated first, because some
 *   browsers open a new window for a created target)
 *
 * The browser is the bridge's own (browser.js): a Chrome with the profile
 * --profile, started when needed. Log in to the sites in it once.
 *
 * Use it from ollama-repl:
 *   qjsm chat-bridge.js serve
 *   OPENAI_API_URL=http://127.0.0.1:8089/v1 OPENAI_API_KEY=x \
 *     qjsm ../ollama-repl/repl.js --provider openai --model deepseek
 *
 * The model name selects the site. serve opens up to --max background
 * tabs per site in the browser's window, one conversation each, so
 * several clients can chat at once; the tabs are closed again on exit. A
 * request that extends the history of a tab's chat goes to that tab and
 * sends only the new turn, otherwise an idle tab is reset to a fresh chat
 * and gets the whole transcript flattened into one prompt. Text is
 * entered with Input.insertText and submitted with a real Enter key
 * event; tabs are never raised, so your own tab and keyboard focus are
 * left alone. Tool
 * calling is emulated, web chats have none: the tools are
 * described in the first prompt and JSON calls in the reply are turned
 * back into tool_calls (see toolPreamble).
 */
import { fetch } from '../../lib/fetch.js';
import { serve, Response } from '../../lib/serve.js';
import { WebSocketStream } from '../../lib/websocketstream.js';
import { ReadableStream } from '../../lib/lws/streams.js';
import { URL } from '../../lib/lws/url.js';
import { ownBrowser, profilePid } from './browser.js';
import { extractCalls, fileTools, PAGE_TEXT } from './tool-calls.js';
import { formatCall, heldPrefix, line, strip } from './history.js';
import { chatId, idIn, newId, titleFor } from './chat-name.js';
import { alive, dropTab, loadTabs, ownPid, reconcile, saveTab, sessionTab } from './tabs.js';
import { attachmentParts, loadAttachments } from './attachments.js';
import * as journal from './watch.js';
import { setLog, log } from './log.js';
import { httpLogged, logChunk } from './http-log.js';
import { restart } from './restart.js';
import { buildTime, saveServe, savedPort, call, running, sameBrowser } from './instance.js';
import { TextDecoder } from 'textcode';
import { setTimeout, signal, SIGINT, SIGTERM, SIGUSR1, mkdir, remove, rename } from 'os';
import { getenv, exit, loadFile, open as fopen, err } from 'std';

/* selectors verified live (2026-11) for deepseek, qwen, gemini, kimi,
   chatgpt (logged out layout), duck, deepai and openrouter. mistral too (answer part). 
   unverified guess: its chat redirects to a login in the test browser.
   a `skip` reason marks a site that was looked at and deliberately not
   adopted (see ACTIVE below). input = prompt box, reply = assistant messages (the
   last one is read), drop = parts of one that are not said, busy = on the page
   while the site still answers */
const SITES = {
  deepseek: { name: 'DeepSeek', rank: 1, rename: true, fileBlocks: true, chat: 'https://chat.deepseek.com/a/chat/s/{id}', host: 'chat.deepseek.com', home: 'https://chat.deepseek.com/', sendFailed: 'Send failed. Try again later', input: 'textarea', reply: '.ds-markdown', user: '.ds-message:not(:has(.ds-markdown))', context: null, capabilities: { tools: true, vision: false, reasoning: false, stream: true } },
  qwen: { name: 'Qwen', rank: 2, rename: {
      entry: '.chat-item-drag-active',
      more: 'button[aria-label="Chat Menu"]',
      field: '.qwen-chat-comp-item-rename-modal textarea:not([aria-hidden=true])',
      confirm: '.qwen-chat-comp-item-rename-modal .qwen-chat-v2-btn-black',
    }, chat: 'https://chat.qwen.ai/c/{id}', host: 'chat.qwen.ai', home: 'https://chat.qwen.ai/', input: 'textarea.message-input-textarea, textarea', ready: '/api/v2/chats/?page=', pick: { open: '.header-left .ant-dropdown-trigger', option: '.wms-list__item', default: 'Qwen3.8-Max' }, attachOpen: ['.mode-select-open', '[role=menuitem].mode-select-common-item'], attached: { card: '.file-card-list > *', busy: '[class*=uploading], [class*=loading-icon]', remove: '.close-button' }, reply: '.qwen-markdown:not([class*=modal], [class*=modal] *)', user: '.chat-user-message .user-message-content', context: null, capabilities: { tools: true, vision: false, reasoning: false, stream: true } },
  gemini: { name: 'Gemini', rank: 3, rename: { entry: 'a[href*="/app/{id}"]', more: 'button[aria-label^="More options for"]' }, drop: 'elicitations, .cdk-visually-hidden', chat: 'https://gemini.google.com/app/{id}', host: 'gemini.google.com', home: 'https://gemini.google.com/app', attached: { card: 'uploader-file-preview', busy: '.loading, mat-spinner', remove: 'button[aria-label="Remove attachment"]' }, input: 'rich-textarea .ql-editor, div[contenteditable="true"]', reply: 'message-content, .model-response-text', user: 'user-query .query-text', context: null, capabilities: { tools: true, vision: true, reasoning: false, stream: true } },
  kimi: { name: 'Kimi', rank: 4, rename: true, chat: 'https://www.kimi.ai/chat/{id}', host: 'www.kimi.ai', home: 'https://www.kimi.ai/chat/', attached: { card: '[data-testid="input-attachment-list"] :is(.image-thumbnail, .file-card-container)', busy: '.uploading, .error', remove: '.image-delete-icon, .file-card-delete' }, input: 'div[contenteditable="true"], textarea', reply: '.segment-assistant', drop: '.process-flow__header, .process-flow__entry:not(.is-body-text)', busy: '.send-button-container.stop', user: '.user-content', context: null, capabilities: { tools: true, vision: false, reasoning: false, stream: true } },
  mistral: { name: 'Mistral', rank: 5, chat: 'https://chat.mistral.ai/chat/{id}', host: 'chat.mistral.ai', home: 'https://chat.mistral.ai/chat', input: 'textarea, div[contenteditable="true"]', reply: '[data-message-part-type="answer"]', user: '[data-message-author-role="user"] .ProseMirror', context: null, capabilities: { tools: true, vision: false, reasoning: false, stream: true } },
  chatgpt: { name: 'ChatGPT', rank: 6, chat: 'https://chatgpt.com/c/{id}', host: 'chatgpt.com', home: 'https://chatgpt.com/', attached: { card: 'figure[data-composer-image-attachment]', busy: '[data-composer-image-upload-status]', remove: '[data-composer-remove-image]' }, input: '#prompt-textarea, #mobile-composer-prompt, div.ProseMirror[contenteditable="true"]', reply: '[data-message-author-role="assistant"], li[data-message-role="assistant"], [data-markdown-text-style="assistant-message"]', user: '[data-user-message-bubble="true"]', context: null, capabilities: { tools: false, vision: false, reasoning: false, stream: true } },
  venice: { host: 'venice.ai', home: 'https://venice.ai/chat', input: 'textarea', reply: '.prose', skip: 'no reply read in a test (anonymous use is rate-limited and gated), so not worth the fragility' },
  duck: { name: 'Duck', rank: 8, chat: 'https://duck.ai/chat?chatID={id}', host: 'duck.ai', home: 'https://duck.ai/chat', maxPrompt: 16000, attached: { card: 'li:has(button[aria-label^="Remove "])', busy: '[data-loading], [data-invalid]', remove: 'button[aria-label^="Remove "]' }, input: 'textarea', reply: 'div.space-y-4.whitespace-normal', context: Math.floor(16000/3.5), capabilities: { tools: false, vision: false, reasoning: false, stream: true } },
  deepai: { name: 'DeepAI', rank: 9, chat: 'https://deepai.org/chat#{id}', host: 'deepai.org', home: 'https://deepai.org/chat', attached: { card: '.upload-preview-container', busy: '.uploading', remove: '.close-button' }, input: '#persistentChatbox', reply: '.markdownContainer', user: '.chatbox-wrapper textarea.chatbox', context: null, capabilities: { tools: false, vision: false, reasoning: false, stream: true } },
  openrouter: { name: 'OpenRouter', rank: 7, host: 'openrouter.ai', home: 'https://openrouter.ai/chat', input: 'textarea', reply: '[data-message-bubble="assistant"]', billing: 'metered', context: null, capabilities: { tools: true, vision: false, reasoning: false, stream: true } },
  aistudio: { host: 'aistudio.google.com', home: 'https://aistudio.google.com/prompts/new_chat', input: 'textarea', reply: 'ms-text-chunk', billing: 'metered', skip: 'free Gemini API key exists, and gemini is already covered by the gemini site' },
  groq: { host: 'console.groq.com', home: 'https://console.groq.com/playground', input: 'textarea', reply: '.prose', billing: 'metered', skip: 'API playground behind a login, not a chat, and groq has an OpenAI-compatible API' },
};

/* extra sites (tests, private deployments): $CHAT_BRIDGE_SITES names a JSON
   file { name: { host, home, input, reply, ... } } merged over SITES (with
   "$replace": true they replace the built-in sites) */
if(getenv('CHAT_BRIDGE_SITES')) {
  const extra = JSON.parse(loadFile(getenv('CHAT_BRIDGE_SITES')) ?? '{}');
  /* "$replace": true drops the built-in sites first (a test that must not route to a real one) */
  if(extra.$replace) for(const k of Object.keys(SITES)) delete SITES[k];
  delete extra.$replace;
  Object.assign(SITES, extra);
}

/* every site has a billing class, default 'free': a consumer chat that can
   only cost money if a human clicks Upgrade (the bridge never clicks
   anything but the prompt box). 'metered' = pay-as-you-go credits or an
   API-style account that charges by use: refused unless the bridge was
   started with --allow-paid (or CHAT_BRIDGE_ALLOW_PAID=1) */
/* sites with a `skip` reason were looked at and deliberately not adopted:
   kept here so they are not evaluated again, but never served or matched */
const ACTIVE = Object.fromEntries(Object.entries(SITES).filter(([, s]) => !s.skip));

/* the request's `model`: a site name, or `site/model` (split at the first slash: openrouter/anthropic/claude-sonnet-4
   is site openrouter, model anthropic/claude-sonnet-4). A name that is no site is not guessed from a substring.
   Returns { site, pick } (pick null = the site's default), or { error } with the HTTP status and message */
function resolveModel(model) {
  const names = Object.keys(ACTIVE);
  const i = model.indexOf('/');
  const site = ACTIVE[model] ? model : i > 0 && ACTIVE[model.slice(0, i)] ? model.slice(0, i) : null;
  if(!site) return { error: { status: 404, code: 'model_not_found', message: `unknown model "${model}", use auto, a site (${names.join(', ')}) or site/model` } };

  const pick = site == model ? null : model.slice(i + 1) || null;
  if(pick && !ACTIVE[site].pick) return { error: { status: 400, code: 'model_selection_unsupported', message: `${site} has no model selection, use the plain name "${site}"` } };
  return { site, pick };
}

/* a site that will not answer: kind is rate_limit, login or not_accepted.
   `retry` = seconds until it is worth trying again */
class SiteRefusal extends Error {
  constructor(kind, message, retry) {
    super(message);
    this.kind = kind;
    this.retry = retry;
  }
}

const REFUSALS = {
  rate_limit: { status: 429, type: 'rate_limit_error', code: 'rate_limit_exceeded' },
  login: { status: 401, type: 'authentication_error', code: 'login_required' },
  not_accepted: { status: 502, type: 'api_error', code: 'prompt_not_accepted' },
  /* the billing guard: see `billing` in SITES */
  billing: { status: 402, type: 'billing_error', code: 'paid_site_blocked' },
  payment_page: { status: 402, type: 'billing_error', code: 'payment_page_reached' },
};

/* error codes of the bridge itself, see doc/DESIGN.md, "Errors" */
const ERRORS = {
  browser_unreachable: { status: 503, phase: 'browser' },
  page_changed: { status: 502, phase: 'find' },
  chat_not_found: { status: 404, phase: 'find' },
  chat_mismatch: { status: 409, phase: 'verify' },
  chat_ahead: { status: 409, phase: 'verify' },
  invalid_chat: { status: 400, phase: 'find', type: 'invalid_request_error' },
  context_length_exceeded: { status: 400, phase: 'send', type: 'invalid_request_error' },
  attachments_not_supported: { status: 400, phase: 'send', type: 'invalid_request_error' },
  reply_timeout: { status: 504, phase: 'reply' },
  reply_truncated: { status: 502, phase: 'reply' },
  input_busy: { status: 409, phase: 'send' },
  no_browser: { status: 503, phase: 'browser' },
  bridge_error: { status: 502, phase: null },
};

/* a failure that is not the site refusing; extra = { phase, turns } */
class BridgeError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

const inputBusy = () => new BridgeError('input_busy', 'the input box holds text the bridge did not type, it is left as it is', { phase: 'send', retry: 5 });

const unreachable = what => new BridgeError('browser_unreachable', `nothing answers on the browser's debugging port (${what})`);

/* any failure as { status, retry, body } of the OpenAI error shape. ctx = { chat (the tab), ref ({ id, url }) } */
function failure(e, ctx = {}) {
  if(ctx.chat?.cdp.closed && !(e instanceof SiteRefusal)) e = unreachable(e.message);
  const refusal = e instanceof SiteRefusal ? (REFUSALS[e.kind] ?? REFUSALS.not_accepted) : null;
  const code = refusal?.code ?? (ERRORS[e.code] ? e.code : 'bridge_error');
  const d = refusal ?? ERRORS[code];
  const sent = !!ctx.chat?.sent;
  const phase = e.phase ?? (refusal ? (e.kind == 'login' ? 'login' : sent ? 'reply' : 'send') : (ERRORS[code].phase ?? ctx.chat?.phase ?? 'send'));
  const error = { message: e.message, type: d.type ?? 'api_error', code, param: null, phase, prompt_sent: sent, ...(e.retry ? { retry_after: Math.ceil(e.retry) } : {}), chat: ctx.ref ?? null, ...(e.turns ? { turns: e.turns } : {}) };
  return { status: d.status, retry: e.retry, body: { error } };
}

/* a path the site would only send a tab to for a purchase */
const PAY_RE = /\/(checkout|billing|pricing|subscribe|subscription|upgrade|payment|purchase|plans?)(\/|$|\?)/i;

/* new page text that says the quota is used up (de/en) */
const LIMIT_RE = /(message|nachrichten|usage|request|anfrage|daily|tages|free)[\s-]*(limit|quota|kontingent)|limit[\s\w]{0,20}(reached|erreicht|exceeded|überschritten)|(reached|erreicht|exceeded)[\s\w]{0,30}limit|too many (requests|messages)|zu viele (anfragen|nachrichten)|rate[\s-]?limit|quota (exceeded|exhausted)|out of (free )?(messages|credits)/i;
const LOGIN_RE = /\/(log[-_]?in|sign[-_]?in|sign[-_]?up|auth|authenticate|authorize)\b/i;

/* "in 3 Stunden", "in 45 minutes", "after 2 days" -> seconds, else undefined */
function parseReset(text) {
  const m = /(\d+)\s*(hours?|stunden?|std|h|minutes?|minuten?|min|days?|tage?n?)\b/i.exec(text);
  if(!m) return undefined;
  const unit = m[2].toLowerCase();
  return +m[1] * (/^(h|std|hour|stund)/.test(unit) ? 3600 : /^(d|tag)/.test(unit) ? 86400 : 60);
}

/* a tab that holds nothing of the user's: the bridge may use it */
const BLANK_RE = /^(about:blank|chrome:\/\/(newtab|new-tab-page)\/?|edge:\/\/newtab\/?|brave:\/\/newtab\/?)/;

/* what `check` sends: short, one word back */
const CHECK_PROMPT = 'Reply with the single word: pong';

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* the time (ms) for cooldowns and limits: the file of --clock (unix seconds, for tests) when it holds one.
   Waits for a reply stay on the real clock */
let clockFile = null;
const now = () => (clockFile && +loadFile(clockFile) * 1000) || Date.now();

class CDP {
  #id = 0;
  #pending = new Map();
  #writer;

  async open(wsUrl) {
    const { readable, writable } = await new WebSocketStream(wsUrl).opened;
    this.#writer = writable.getWriter();
    this.#read(readable);
  }

  async #read(readable) {
    const reader = readable.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for(;;) {
      const { done, value } = await reader.read();
      if(done) break;
      buf += typeof value == 'string' ? value : dec.decode(value, { stream: true });
      try {
        var msg = JSON.parse(buf);
      } catch(e) {
        continue; /* incomplete frame, keep buffering */
      }
      buf = '';
      const p = this.#pending.get(msg.id);
      if(!p) continue;
      this.#pending.delete(msg.id);
      if(msg.error) p.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
      else p.resolve(msg.result);
    }
    for(const p of this.#pending.values()) p.reject(unreachable('the connection dropped'));
    this.closed = true;
  }

  close() {
    this.#writer?.close().catch(() => {});
  }

  send(method, params = {}) {
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      if(this.closed) return reject(unreachable('the connection is closed'));
      this.#pending.set(id, { resolve, reject });
      Promise.resolve(this.#writer.write(JSON.stringify({ id, method, params }))).catch(e => {
        this.#pending.delete(id);
        reject(unreachable(e.message));
      });
    });
  }

  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if(r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
}

/* page-side function: the matches of a selector that are not inside another match (one element per message) */
const OUTERMOST = `sel => { const n = [...document.querySelectorAll(sel)]; return n.filter(e => !n.some(o => o != e && o.contains(e))); }`;

/* page-side function: the position of a message in a list the site keeps only partly on the page (deepseek),
   null where all of it is there */
const KEY = `e => { const k = e.closest('[data-virtual-list-item-key]')?.getAttribute('data-virtual-list-item-key'); return k == null || +k < 0 ? null : +k; }`;

/* one Chat per browser tab: owns the CDP session and serializes asks */
class Chat {
  history = []; /* messages known to be in the open chat */
  session = null; /* the session this tab belongs to */
  dirty = false; /* anything typed since the page was loaded */
  model = null; /* the model picked on the site (site/model), null = the site's default */
  picked = null; /* the model picked in the page that was loaded last */
  stopped = false; /* set by interrupt(): the running ask() returns at its next poll */
  busy = false;
  sent = false; /* the current prompt reached the page */
  phase = 'send'; /* where the current ask() is */
  boundUrl = null; /* the chat a client named, while the tab holds it */
  #tail = Promise.resolve();

  constructor(site, cdp, opts) {
    this.site = site;
    this.cdp = cdp;
    this.opts = opts;
  }

  /* every turn on the page, oldest first: [{ role, content }]. User turns only where the site names them (`user`) */
  async readTurns() {
    const { reply, user, drop } = this.site;
    const turns = await this.cdp.eval(`(() => { const text = ${PAGE_TEXT}; const user = ${JSON.stringify(user ?? null)}, drop = ${JSON.stringify(drop ?? null)};
      return (${OUTERMOST})(${JSON.stringify(user ? `${reply}, ${user}` : reply)}).map(e => ({ role: user && e.matches(user) ? 'user' : 'assistant', content: text(e, drop), key: (${KEY})(e) })); })()`);
    /* a message just sent has no key yet: its neighbours' places give its own */
    let prev = null;
    for(const t of turns) prev = t.key ??= prev == null ? null : prev + 1;
    let next = null;
    for(let i = turns.length; i-- > 0; ) next = turns[i].key ??= next == null ? null : next - 1;
    return turns;
  }

  readReply() {
    return this.cdp.eval(`(() => { const n = (${OUTERMOST})(${JSON.stringify(this.site.reply)});
      const busy = !!document.querySelector(${JSON.stringify(this.site.busy ?? null)} || null);
      const last = n[n.length - 1]; if(!last) return { count: 0, text: '', busy };
      return { busy, count: (${KEY})(last) ?? n.length, text: (${PAGE_TEXT})(last, ${JSON.stringify(this.site.drop ?? null)}) }; })()`);
  }

  /* scrolls the conversation by `screens` (negative: towards the older turns), without it to the newest turn;
     false if it did not move */
  scroll(screens = null) {
    return this.cdp.eval(`(() => { let e = (${OUTERMOST})(${JSON.stringify(this.site.reply)})[0];
      while(e && !(e.scrollHeight > e.clientHeight + 5 && /auto|scroll/.test(getComputedStyle(e).overflowY))) e = e.parentElement;
      if(!e) return false;
      const at = e.scrollTop;
      e.scrollTop = ${screens === null} ? e.scrollHeight : Math.max(0, at + e.clientHeight * ${screens ?? 0});
      return e.scrollTop != at; })()`);
  }

  /* a page in the middle of a navigation has no body (or no execution
     context yet): that is an empty state, not an error */
  pageState() {
    return this.cdp
      .eval(`(() => { const split = t => (t ?? '').split('\\n').map(l => l.trim()).filter(Boolean);
        /* chat titles in a sidebar that loads late are no notice of the site */
        const chat = ${JSON.stringify(`${this.site.input}, ${this.site.reply}`)};
        const side = new Set([...document.querySelectorAll('nav, aside, [class*=sidebar i], [class*=chat-item i]')].filter(e => !e.querySelector(chat)).flatMap(e => split(e.innerText)));
        return { href: location.href, lines: split(document.body?.innerText).filter(l => !side.has(l)) }; })()`)
      .catch(() => ({ href: '', lines: [] }));
  }

  /* what the input box holds, '' also where there is none */
  inputText() {
    return this.cdp.eval(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(this.site.input)})].find(e => e.offsetParent);
      return e ? (e.value ?? e.innerText).trim() : ''; })()`);
  }

  /* text a person has typed and not sent; a tab that is still loading holds none */
  async hasDraft() {
    return !!(await this.inputText().catch(() => ''));
  }

  /* throws rather than load another page over typed text */
  async keepDraft() {
    if(await this.hasDraft()) throw inputBusy();
  }

  /* remove an unsent prompt, so it does not pile up in front of the next one */
  clearInput() {
    return this.cdp.eval(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(this.site.input)})].find(e => e.offsetParent);
      if(e) { e.focus(); document.execCommand('selectAll'); document.execCommand('delete'); } })()`).catch(() => {});
  }

  async waitInput(ms = 20000) {
    const sel = JSON.stringify(this.site.input), ready = this.site.ready;
    /* a page that is still starting draws the input already and drops what is sent from it */
    const started = ready ? `performance.getEntriesByType('resource').some(e => e.name.includes(${JSON.stringify(ready)}))` : true;
    let input = false;
    for(const end = Date.now() + ms; Date.now() < end; await sleep(300)) {
      input = await this.cdp.eval(`!![...document.querySelectorAll(${sel})].find(e => e.offsetParent)`).catch(() => false); /* false while navigating */
      if(input && (await this.cdp.eval(`${started}`).catch(() => false))) return;
      if(this.cdp.closed) throw unreachable('the connection dropped');
      this.checkLogin((await this.pageState()).href);
    }
    if(input) return; /* never saw it: try anyway, the site may have renamed the request */
    throw new BridgeError('page_changed', 'input field not found, selector outdated? (try: eval)');
  }

  /* throws when the tab is on a login page */
  checkLogin(href) {
    if(href && LOGIN_RE.test(new URL(href).pathname)) throw new SiteRefusal('login', `${this.site.host} wants a login (${href})`, 30);
  }

  inputEmpty() {
    return this.cdp.eval(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(this.site.input)})].find(e => e.offsetParent);
      return !e || !(e.value ?? e.innerText).trim(); })()`);
  }

  /* where a chat with this model starts: `pick.url` is a template with {model}, else the home page */
  startUrl(model) {
    return model && this.site.pick?.url ? this.site.pick.url.replace('{model}', encodeURI(model)) : this.site.home;
  }

  /* a fresh chat on the site, with `model` picked (null = the site's default). A tab that is still clean and has the
     right model is kept as it is. The page is navigated, then `pick` (URL template, or `open` + `option` selectors
     clicked in the page) and `reset` (a script for a known start state: leave an image mode, say) run */
  async newChat(model = null) {
    /* a site with a default model: a tab that never picked it is not clean */
    const want = model ?? this.site.pick?.default;
    if(this.dirty || this.model !== model || (want && this.picked !== want)) {
      await this.keepDraft();
      this.dirty = true; /* until the start state is reached: a failed pick leaves the tab to be navigated again */
      await this.cdp.send('Page.navigate', { url: this.startUrl(model) });
      log('chat', 'new', { target: this.targetId, model });
      await sleep(500);
      await this.waitInput();
      if(want && this.site.pick?.open) await this.pickUi(want);
      this.picked = want;
      if(this.site.reset) await this.cdp.eval(this.site.reset).catch(() => {});
      this.dirty = false;
    }
    this.model = model;
    this.history = [];
    this.boundUrl = null;
  }

  /* opens the chat at `url` (null: find `ref` in the sidebar) unless the tab already shows it; the chat is never
     replaced by a new one. Returns its URL */
  async openChat(url, ref, model = null) {
    this.history = [];
    this.model = model;
    this.dirty = true;
    const want = url ? chatId(url) : null;
    let { href } = await this.pageState();

    if(!want || chatId(href) != want) {
      await this.keepDraft();
      /* a change of the # part alone would leave the other chat showing */
      if(url?.includes('#')) await this.cdp.send('Page.navigate', { url: 'about:blank' });
      await this.cdp.send('Page.navigate', { url: url ?? this.site.home });
      await sleep(800);
      await this.waitInput();
      ({ href } = await this.pageState());
      this.checkLogin(href);
    }

    if(!want || chatId(href) != want) {
      /* not at its address: the sidebar, which may load late */
      const { Chats } = await import('./chats.js').catch(e => {
        throw new BridgeError('chat_not_found', `"${ref}" is not at its address and the sidebar cannot be searched (${e.message})`);
      });
      const chats = new Chats(this.cdp, this.site);
      let found = { ok: false, why: 'the sidebar lists no such chat' };
      for(let i = 0; i < 10 && !found.ok; i++, await sleep(500)) found = await chats.select(ref).catch(e => ({ ok: false, why: e.message }));
      if(!found.ok) throw new BridgeError('chat_not_found', `chat "${ref}" not found on ${this.site.host}: ${found.why}`);
      ({ href } = await this.pageState());
    }

    log('chat', 'opened', { target: this.targetId, url: href });
    return (this.boundUrl = href);
  }

  /* the chat of this tab's site titled `title` in its sidebar, opened. null if there is none; a site the bridge
     cannot rename chats on is not searched */
  async findChat(title) {
    if(!this.site.rename) return null;
    const { Chats } = await import('./chats.js');
    const chats = new Chats(this.cdp, this.site);
    const { href } = await this.pageState();
    if(new URL(href).host != this.site.host) {
      await this.cdp.send('Page.navigate', { url: this.site.home });
      await sleep(800);
    }
    await this.waitInput();
    this.checkLogin((await this.pageState()).href);
    /* the sidebar may load late: wait longer while it is empty */
    for(let i = 0, listed = 0; i < 10 && listed < 3; i++, await sleep(500)) {
      const all = await chats.list();
      if(all.length) listed++;
      const hit = all.find(c => c.title == title && c.id);
      if(!hit) continue;
      this.dirty = true;
      const r = await chats.select(hit.id);
      if(!r.ok) throw new BridgeError('chat_not_found', `chat "${title}" is listed on ${this.site.host} and cannot be opened: ${r.why}`);
      return (await this.pageState()).href;
    }
    return null;
  }

  /* open the site's model menu and click the entry whose text contains the model (case-insensitive) */
  async pickUi(model) {
    const { open, option } = this.site.pick;
    for(let i = 0; i < 40; i++) {
      /* (again) while no entry shows: the button can come late, and a second click would close the menu */
      await this.cdp.eval(`[...document.querySelectorAll(${JSON.stringify(option)})].some(e => e.offsetParent) || document.querySelector(${JSON.stringify(open)})?.click()`).catch(() => {});
      await sleep(250);
      const hit = await this.cdp.eval(`(() => { const want = ${JSON.stringify(model.toLowerCase())};
        const e = [...document.querySelectorAll(${JSON.stringify(option)})].find(e => e.offsetParent && e.innerText.toLowerCase().includes(want));
        if(!e) return false; e.click(); return true; })()`).catch(() => false);
      if(hit) {
        await sleep(300);
        return;
      }
    }
    throw new Error(`${this.site.host} has no model matching "${model}" in its menu`);
  }

  /* stop the running ask(): it returns at its next poll */
  interrupt() {
    this.stopped = true;
  }

  /* abandon an answer the client no longer wants: the site keeps generating until the page is left, so go home */
  async abandon() {
    this.dirty = true;
    this.history = [];
    await this.newChat(this.model).catch(() => {});
  }

  /* how many messages of the request the open chat already holds (what follows is new), -1 if it does not hold the start */
  held(messages, model = null) {
    return this.model === model ? heldPrefix(this.history, messages) : -1;
  }

  /* a real mouse event at a point of the page (hover and menus of a site react to real ones, not to .click()) */
  async mouse(type, x, y) {
    await this.cdp.send('Input.dispatchMouseEvent', { type, x, y, button: type == 'mouseMoved' ? 'none' : 'left', buttons: type == 'mousePressed' ? 1 : 0, clickCount: type == 'mouseMoved' ? 0 : 1 });
  }

  async click(x, y) {
    await this.mouse('mouseMoved', x, y);
    await this.mouse('mousePressed', x, y);
    await this.mouse('mouseReleased', x, y);
  }

  /**
   * names the open chat `title` in the site's sidebar the way a person does: hover its entry (the link holding the chat
   * id of the URL), click its "..." button, click Rename (Edit chat name), type, Enter, read the entry back.
   * The site's `rename` is true or { entry, more, item } (CSS for the entry with {id}, CSS for the button, regex for the
   * menu item). Never throws; the answer says which step failed.
   *
   * @returns {Promise<{ok: boolean, why?: string}>}
   */
  async rename(title) {
    const cfg = this.site.rename === true ? {} : this.site.rename;
    if(!cfg) return { ok: false, why: 'the site has no rename' };

    const { href } = await this.pageState();
    const id = chatId(href);
    if(!id) return { ok: false, why: 'no chat id in the page URL' };

    const entry = (cfg.entry ?? 'a[href*="{id}"]').replace('{id}', id);
    const item = cfg.item ?? '^(rename|edit chat name|edit name|edit title|rename chat)$';
    const more = cfg.more ?? '';
    const read = () => this.cdp.eval(`(() => { const a = [...document.querySelectorAll(${JSON.stringify(entry)})].find(e => e.offsetParent); return a ? a.innerText : null; })()`).catch(() => null);
    const at = js => this.cdp.eval(js).catch(() => null);
    /* closes a menu or dialog left open */
    const escape = async () => {
      for(const type of ['keyDown', 'keyUp']) await this.cdp.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
    };

    /* the sidebar, the menu and the field may appear late: `n` tries, 200 ms apart */
    const poll = async (js, n = 10) => {
      let v = await at(js);
      for(let i = 1; i < n && !v; i++) {
        await sleep(200);
        v = await at(js);
      }
      return v;
    };

    try {
      const rect = await poll(`(() => { const a = [...document.querySelectorAll(${JSON.stringify(entry)})].find(e => e.offsetParent);
        if(!a) return null; a.scrollIntoView({ block: 'nearest' }); const r = a.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`, 40);
      if(!rect) return { ok: false, why: 'the sidebar entry of the chat is not on the page (sidebar closed?)' };
      /* a designator alone does not say that the name after it is the new one */
      const named = text => (idIn(title) ? String(text ?? '').replace(/\s+/g, ' ').includes(title) : String(text ?? '').trim().split('\n')[0] === title);
      if(named(await read())) return { ok: true };

      await this.mouse('mouseMoved', rect.x, rect.y);
      await sleep(300);
      /* the "..." button: the right-most visible button-like element in the entry or one of its parents */
      const btn = await at(`(() => { const a = [...document.querySelectorAll(${JSON.stringify(entry)})].find(e => e.offsetParent);
        const sel = ${JSON.stringify(more || 'button, [role=button], [aria-haspopup], [class*=more i], [class*=menu i], [class*=dot i], [class*=action i], [class*=option i]')};
        const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility != 'hidden'; };
        for(let n = a, d = 0; n && d < 4; n = n.parentElement, d++) {
          const c = [...n.querySelectorAll(sel)].filter(e => e != a && !e.contains(a) && vis(e));
          if(c.length) { const b = c.map(e => e.getBoundingClientRect()).sort((x, y) => y.right - x.right)[0]; return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; }
        }
        return null; })()`);
      if(!btn) return { ok: false, why: 'no "..." button on the sidebar entry' };

      await this.click(btn.x, btn.y);
      await sleep(200);
      const mi = await poll(`(() => { const re = new RegExp(${JSON.stringify(item)}, 'i');
        const c = [...document.querySelectorAll('[role=menuitem], [class*=menu-item], [class*=menuitem], li, div, span, button')].filter(e => e.offsetParent && re.test(e.innerText.trim()) && !e.querySelector('[role=menuitem]'));
        if(!c.length) return null; const r = c.map(e => e.getBoundingClientRect()).sort((x, y) => x.width * x.height - y.width * y.height)[0]; return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      if(!mi) {
        await escape();
        return { ok: false, why: 'the menu has no Rename item' };
      }

      await this.click(mi.x, mi.y);
      await sleep(200);
      /* the field the click opened: the site's own, else the focused one or a visible text input, never the composer */
      const editing = await poll(`(() => { const own = ${JSON.stringify(cfg.field ?? '')}, composer = ${JSON.stringify(this.site.input)};
        const ok = e => e && (e.tagName == 'INPUT' || e.tagName == 'TEXTAREA' || e.isContentEditable) && (own || e != document.querySelector(composer));
        let e = own ? document.querySelector(own) : document.activeElement;
        if(!own && !ok(e)) e = [...document.querySelectorAll('input:not([type=hidden]):not([type=checkbox]):not([type=radio]), [contenteditable=true]')].find(x => x.offsetParent && x.id != 'prompt' && !x.matches(composer) && ok(x));
        if(!ok(e)) return false; e.focus(); if(e.select) e.select(); else { const r = document.createRange(); r.selectNodeContents(e); const s = getSelection(); s.removeAllRanges(); s.addRange(r); } return true; })()`);
      if(!editing) {
        await escape();
        return { ok: false, why: 'Rename opened no text field' };
      }

      await this.cdp.send('Input.insertText', { text: title });
      await sleep(150);
      if(cfg.confirm) {
        const ok = await at(`(() => { const e = document.querySelector(${JSON.stringify(cfg.confirm)}); if(!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
        if(!ok) {
          await escape();
          return { ok: false, why: 'the rename dialog has no confirm button' };
        }
        await this.click(ok.x, ok.y);
      } else {
        for(const type of ['keyDown', 'keyUp']) await this.cdp.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: type == 'keyDown' ? '\r' : undefined });
      }
      for(let i = 0; i < 25; i++) {
        await sleep(200);
        if(named(await read())) return { ok: true };
      }
      await escape();
      return { ok: false, why: `the sidebar shows "${String(await read()).slice(0, 40)}" after the rename` };
    } catch(e) {
      return { ok: false, why: e.message };
    }
  }

  /* true if the open chat holds the start of the request: a user turn or a tool round goes into it, no new chat */
  continues(messages, model = null) {
    return this.held(messages, model) >= 0;
  }

  /* put files ({ name, mime, b64 }) into the page's file input the way a person's choice would: a File built in the
     page, set on the input through a DataTransfer, then input and change events. No local path, so it works with a
     browser on another host. The site's `attachOpen` is clicked first, and its `attached` cards tell whether the
     upload arrived */
  async attach(files) {
    const sel = this.site.attach ?? 'input[type=file]';
    const { attached } = this.site;
    await this.openAttach();
    const had = attached ? await this.cards() : 0;
    /* each file goes to the first input that takes its kind, a page may have one for photos and one for documents.
       Result: true, or the file no input takes, or false while the page has no input at all */
    const put = async () => {
      let ok = false;
      for(let i = 0; i < 10 && ok !== true; i++) {
        ok = await this.cdp.eval(`(() => { const inputs = [...document.querySelectorAll(${JSON.stringify(sel)})]; if(!inputs.length) return false;
        const takes = (e, f) => !e.accept || e.accept.split(',').map(a => a.trim().toLowerCase()).some(a =>
          a.startsWith('.') ? f.name.toLowerCase().endsWith(a) : a.endsWith('/*') ? f.type.startsWith(a.slice(0, -1)) : f.type == a);
        const chosen = new Map();
        for(const f of ${JSON.stringify(files)}) { const b = atob(f.b64), a = new Uint8Array(b.length); for(let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i);
          const file = new File([a], f.name, { type: f.mime }), e = inputs.find(e => takes(e, file));
          if(!e) return f.name;
          if(!chosen.has(e)) chosen.set(e, new DataTransfer());
          chosen.get(e).items.add(file); }
        for(const [e, dt] of chosen) { e.files = dt.files; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); }
        return true; })()`);
        if(ok !== true) await sleep(300);
      }
      if(ok !== true) throw new SiteRefusal('not_accepted', ok ? `${this.site.host} has no file input that takes ${ok}` : `${this.site.host} has no file input (${sel}) for the attachments`);
    };
    await put();
    const mb = files.reduce((n, f) => n + (f.b64.length * 3) / 4, 0) / 1048576;
    if(!attached) return sleep(1500 + 500 * mb);
    for(let polls = 1, end = Date.now() + (attached.seconds ?? 60 + 10 * mb) * 1000; Date.now() < end; polls++, await sleep(500)) {
      if((await this.cards(had)) >= files.length) return;
      /* a page still loading drops files without a word: no card at all after 5 s, so they go in again */
      if(polls % 10 == 0 && (await this.cards()) == had) await put();
    }
    await this.removeCards(had);
    throw new SiteRefusal('not_accepted', `${this.site.host} did not finish uploading ${files.map(f => f.name).join(', ')}`);
  }

  /* clicks the selectors of `attachOpen` in order. Again from the first when one does not show up: a menu does not
     open on a page that is still loading */
  async openAttach() {
    const steps = [this.site.attachOpen ?? []].flat();
    for(let tries = 0; tries < 5 && steps.length; tries++) {
      let i = 0;
      for(; i < steps.length; i++) {
        const clicked = await this.cdp.eval(`(async () => { for(let i = 0; i < 15; i++, await new Promise(r => setTimeout(r, 100))) {
          const e = document.querySelector(${JSON.stringify(steps[i])}); if(!e) continue;
          for(const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'])
            e.dispatchEvent(new (t.startsWith('pointer') ? PointerEvent : MouseEvent)(t, { bubbles: true, button: 0 }));
          return true; }
          return false; })()`);
        if(!clicked) break;
      }
      await sleep(500);
      if(i == steps.length) return;
    }
  }

  /* how many upload cards after the first `had` are done, all of them without `had` */
  cards(had) {
    const { card, busy } = this.site.attached;
    return this.cdp.eval(`(() => { const all = [...document.querySelectorAll(${JSON.stringify(card)})], busy = ${JSON.stringify(busy)};
      ${had == null ? 'return all.length;' : `return all.slice(${had}).filter(c => !c.matches(busy) && !c.querySelector(busy)).length;`} })()`);
  }

  /* takes the cards after the first `had` out of the prompt box, they would go with the next prompt */
  removeCards(had) {
    const { card, remove } = this.site.attached;
    return this.cdp.eval(`[...document.querySelectorAll(${JSON.stringify(card)})].slice(${had}).forEach(c => c.querySelector(${JSON.stringify(remove)})?.click())`).catch(() => {});
  }

  /* async generator: yields the reply text as it grows, returns when idle */
  async *#ask(prompt, o = {}) {
    this.stopped = false;
    this.phase = 'send';
    this.sent = this.resumed = !!o.resume;
    await this.waitInput();
    if(o.resume) {
      this.dirty = true;
      return yield* this.#reply(o.resume, await this.pageState(), prompt, o);
    }
    /* never type into text a person left there; o.inputWait = seconds to wait for them */
    for(const end = Date.now() + (o.inputWait ?? 0) * 1000; await this.hasDraft(); await sleep(500)) if(Date.now() >= end) throw inputBusy();
    this.dirty = true;
    if(o.files?.length) await this.attach(o.files);
    const before = await this.readReply();
    const start = await this.pageState();
    const seen = new Set(start.lines);
    const startPath = start.href ? new URL(start.href).pathname : '';
    /* looked at and focused in one step, the person may have started typing meanwhile */
    const free = await this.cdp.eval(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(this.site.input)})].find(e => e.offsetParent);
      if((e.value ?? e.innerText).trim()) return false; e.focus(); return true; })()`);
    if(!free) throw inputBusy();
    await this.cdp.send('Input.insertText', { text: prompt });
    await sleep(300);
    const typed = await this.inputText();
    let left = typed;
    /* Enter, repeated until the input has emptied = the page took it */
    for(let tries = 0; tries < 4; tries++) {
      /* never press Enter anywhere but in the prompt box: with focus on a
         button (an Upgrade dialog, say) it would activate that button */
      const focused = await this.cdp.eval(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(this.site.input)})].find(e => e.offsetParent);
        if(!e) return false; e.focus(); return e === document.activeElement || e.contains(document.activeElement); })()`);
      if(!focused) {
        await this.clearInput();
        this.sent = false;
        throw new SiteRefusal('not_accepted', 'the prompt box does not have the focus, not pressing Enter');
      }
      if(!tries) {
        this.sent = true;
        log('send', 'typed', { target: this.targetId, chars: prompt.length, files: o.files?.length || undefined });
        o.onSend?.(before);
      }
      for(const type of ['keyDown', 'keyUp'])
        await this.cdp.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: type == 'keyDown' ? '\r' : undefined });
      for(let i = 0; i < 10; i++) {
        await sleep(300);
        if(await this.inputEmpty()) break;
      }
      /* Enter again only while the box holds what was typed: anything else there is a person's */
      left = await this.inputText();
      if(!left || left != typed) break;
    }

    if(left && left == typed) {
      await this.clearInput();
      this.sent = false;
      const st = await this.pageState();
      log('send', 'not_taken', { target: this.targetId });
      throw this.refusal(st, seen, prompt, startPath) ?? new SiteRefusal('not_accepted', 'the page did not take the prompt (a dialog in the way? try: eval)');
    }

    yield* this.#reply(before, start, prompt, o);
  }

  /* the reply that follows `before` = { count, text }, as it grows */
  async *#reply(before, start, prompt, o) {
    const seen = new Set(start.lines);
    const startPath = start.href ? new URL(start.href).pathname : '';
    this.phase = 'reply';

    /* the request's override, else the site's own expected latency, else the bridge's option */
    const timeout = o.timeout ?? this.site.timeout ?? this.opts.timeout;
    const idle = o.idle ?? this.site.idle ?? this.opts.idle;
    const deadline = Date.now() + timeout * 1000;
    let last = null, changed = Date.now();
    while(Date.now() < deadline) {
      await sleep(400);
      if(this.stopped) return log('reply', 'interrupted', { target: this.targetId });
      const cur = await this.readReply();
      if(this.cdp.closed) throw unreachable('the connection dropped');
      /* a reopened page may still be loading its older replies */
      if((o.resume && cur.count < before.count) || (cur.count <= before.count && cur.text == before.text)) {
        const why = this.refusal(await this.pageState(), seen, prompt, startPath);
        if(why) {
          if(why.kind == 'not_accepted') this.sent = false;
          throw why;
        }
        continue;
      }
      if(cur.text != last) {
        last = cur.text;
        changed = Date.now();
        yield last;
      } else if(last && !cur.busy && Date.now() - changed >= idle * 1000) return log('reply', 'done', { target: this.targetId, chars: last.length, ms: Date.now() - deadline + timeout * 1000 });
    }
    log('reply', last === null ? 'timeout' : 'truncated', { target: this.targetId, chars: last?.length, seconds: timeout });
    if(last === null) throw new BridgeError('reply_timeout', 'no reply seen before timeout');
    if(o.strict) throw new BridgeError('reply_truncated', 'the reply was still growing at the timeout');
  }

  /* a SiteRefusal if the page now says it will not answer, else undefined.
     only text that is new since before the send counts, and not the
     prompt's own lines (the user bubble echoes them) */
  refusal(state, seen, prompt, startPath) {
    if(!state.href) return undefined; /* page mid-navigation, look again next poll */
    const path = new URL(state.href).pathname;
    if(path != startPath && PAY_RE.test(path)) return new SiteRefusal('payment_page', `${this.site.host} sent the tab to a payment page (${path}); the bridge never buys anything, close it yourself`, 300);
    if(path != startPath && LOGIN_RE.test(path)) return new SiteRefusal('login', `${this.site.host} wants a login (${state.href})`, 30);
    const fresh = state.lines.filter(l => !seen.has(l) && !prompt.includes(l)).join('\n');
    const { sendFailed } = this.site;
    if(sendFailed && fresh.includes(sendFailed)) return new SiteRefusal('not_accepted', `${this.site.host}: ${fresh.split('\n').find(l => l.includes(sendFailed))}`, 60);
    const m = LIMIT_RE.exec(fresh);
    if(!m) return undefined;
    const line = fresh.split('\n').find(l => LIMIT_RE.test(l)) ?? m[0];
    return new SiteRefusal('rate_limit', `${this.site.host}: ${line}`, parseReset(fresh.slice(fresh.indexOf(line))) ?? 900);
  }

  /* serialized: one prompt at a time per tab */
  ask(prompt, o) {
    const prev = this.#tail;
    let release;
    this.#tail = new Promise(r => (release = r));
    return (async function* (self) {
      await prev;
      try {
        yield* self.#ask(prompt, o);
      } finally {
        release();
      }
    })(this);
  }
}


/* tool calling is emulated: the tools are described in the first prompt
   of a chat and JSON calls found in the reply become tool_calls again */
/* an example call for the first tool, filled from its schema */
function exampleCall(tools) {
  const t = tools[0].function ?? tools[0];
  const props = t.parameters?.properties ?? {};
  const args = {};
  for(const [k, v] of Object.entries(props))
    args[k] = v.type == 'number' || v.type == 'integer' ? 1 : v.type == 'boolean' ? true : /path|file/i.test(k) ? 'notes.txt' : 'example';
  return { name: t.name, arguments: args };
}

/* The tools are described in the first prompt of a chat. Several sites wrap
   their own system prompt around ours and answer "I have no such tools", so
   the text says whose tools these are, shows a worked exchange, and
   TOOL_REMINDER is added at the end of every prompt (what is read last wins). */
/* how to write a file or a patch as a code block instead of a call, '' where the tools cannot take it */
function fileNotes(tools) {
  const { write, patch } = fileTools(tools);
  const fence = '\x60\x60\x60',
    notes = [];
  if(write) notes.push(`A new file (instead of a ${write.name} call):\n\nWRITE_FILE: \`path/to/file\`\n${fence}c\nthe whole content of the file\n${fence}\nEND_FILE`);
  if(patch) notes.push(`A change to an existing file (instead of a ${patch.name} call):\n\nPATCH_FILE: \`path/to/file\`\n${fence}diff\n@@\n unchanged line before\n-the line as it is now\n+the line as it shall be\n unchanged line after\n${fence}\nEND_FILE`);
  if(!notes.length) return '';
  return `\n\nFiles are written as code blocks, not as JSON. These shapes replace the one above for them:\n\n${notes.join('\n\n')}\n\nKeep the path in backquotes and the END_FILE line. Copy indentation and unchanged lines exactly; every hunk needs enough unchanged lines to be found once. If the content itself holds ${fence}, fence the block with four backquotes. Several blocks may follow each other; each call and each hunk gets its result, in order.`;
}

const fileReminder = tools => {
  const { write, patch } = fileTools(tools);
  const shapes = [write && 'a new file as WRITE_FILE: `path` + code block + END_FILE', patch && 'a change as PATCH_FILE: `path` + diff block + END_FILE'].filter(Boolean);
  return shapes.length ? ` Write ${shapes.join(', ')}, not as JSON.` : '';
};

function toolPreamble(tools, format = 'json', blocks = false) {
  const list = tools.map(t => `- ${(t.function ?? t).name}: ${(t.function ?? t).description ?? ''}\n  parameters: ${JSON.stringify((t.function ?? t).parameters ?? {})}`).join('\n');
  const ex = exampleCall(tools);
  const call = formatCall(ex.name, ex.arguments, format);
  const shape = format == 'xml' ? 'one <tool_call> element (parameter values as plain text, no quoting or escaping)' : 'one fenced block';
  return `You are the language-model engine of an automated agent. No human reads this chat: a program parses every reply you write and carries out the tool calls in it. The tools below belong to that program, not to this website, so it does not matter which tools or features this website normally has: you can use these, and you do have access to the files and the system through them.

Tools:
${list}

A tool call is your whole reply: ${shape}, nothing before or after it (one per call if you need several):

${call}

The program runs the call and answers with a message that starts with "[tool result]". Then you continue. A short worked example:

program: Task: use the tool ${ex.name} as in the example above.
you:
${call}
program: [tool result]
(whatever the tool printed)
you: (the answer, in plain text, once no further tool is needed)

Rules: never search the web, never say you lack tools or file access, never describe a call in prose instead of making it, never invent what a tool would return - call it. Use only the tools listed, in exactly this format. When no tool is needed, answer in plain text.${blocks ? fileNotes(tools) : ''}`;
}

const TOOL_REMINDER = (format = 'json', tools = null) => `\n\n(Reminder: if you need a tool, your whole reply is one ${format == 'xml' ? '<tool_call> element' : 'tool_call block'}.${tools ? fileReminder(tools) : ''} Never say you cannot use the tools; call them.)`;

/* returns { prompt, fresh }: only what is new (the user turn, or the tool results of a tool round) if the chat already
   holds the start of the conversation, else the whole transcript flattened into one prompt */
function planPrompt(messages, chat, model = null, format = 'json') {
  const last = messages[messages.length - 1];
  const held = chat.held(messages, model);
  if(held >= 0) return { prompt: messages.slice(held).map(line).join('\n\n'), fresh: false, sent: messages.slice(held) };

  const names = { system: 'System', user: 'User', assistant: 'Assistant', tool: 'Tool' };
  const body = messages.length == 1 ? line(last) : messages.map(m => `${names[m.role] ?? m.role}: ${line(m, format)}`).join('\n\n') + '\n\nAssistant:';
  return { prompt: body, fresh: true, sent: messages };
}

/* what a request adds to a named chat: the messages after its last assistant one (all of them if there is none) */
function newTurn(messages, format = 'json') {
  let i = messages.length;
  while(i-- > 0) if(messages[i].role == 'assistant') break;
  const sent = messages.slice(i + 1);
  const prompt = i < 0 ? planPrompt(messages, { held: () => -1 }, null, format).prompt : sent.map(m => line(m, format)).join('\n\n');
  return { prompt, sent, expected: i < 0 ? null : messages[i] };
}

/* chats the bridge created, so they can be listed and cleaned up later:
   ~/.cache/chat-bridge/chats.json, [{ site, url, created, id (cb-xxxxxx), session, title, renamed, tries, why,
   conv (only if made by POST /v1/conversations), metadata, model, and of the last turn of a named chat:
   turn, prev, before, count, reply, given, delivered }] */
const CHATS_DIR = `${getenv('HOME') ?? '.'}/.cache/chat-bridge`;
const CHATS_FILE = `${CHATS_DIR}/chats.json`;
const SERVE_FILE = `${CHATS_DIR}/serve.json`;
/* of the code this process runs: read before anything can change the files */
const BUILD = buildTime(scriptArgs[0]);
const TABS_DIR = `${CHATS_DIR}/tabs`;

/* the name a session goes by: its chat's id and title */
const sessionName = label => String(label ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || null;

/* a file's content is replaced at once, never half written */
function replaceFile(path, text) {
  mkdir(`${getenv('HOME') ?? '.'}/.cache`, 0o755);
  mkdir(CHATS_DIR, 0o755);
  mkdir(`${CHATS_DIR}/items`, 0o700);
  mkdir(`${CHATS_DIR}/watch`, 0o700);
  const f = fopen(`${path}.tmp`, 'w');
  if(!f) throw new Error(`cannot write ${path}`);
  f.puts(text);
  f.close();
  if(rename(`${path}.tmp`, path)) throw new Error(`cannot write ${path}`);
}

function loadChats() {
  try {
    return JSON.parse(loadFile(CHATS_FILE) ?? '[]');
  } catch(e) {
    return [];
  }
}

const saveChats = list => replaceFile(CHATS_FILE, JSON.stringify(list, null, 1));

/* 16 hex digits of a string (two FNV-1a passes): the ids of a record that was saved without any */
function hash(text) {
  const pass = h => {
    for(let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
    return h.toString(16).padStart(8, '0');
  };
  return pass(0x811c9dc5) + pass(0x050c5d1f);
}

/* the ids of a record: its designator and its conversation id, derived from the URL where none is stored */
const recordId = r => r.id ?? `cb-${hash(r.url ?? '').slice(0, 6)}`;
const convId = r => r.conv ?? `conv_${hash(r.url ?? '')}`;

/* one chat has several addresses (kimi adds a query): it is told by its site and id */
const chatKey = (name, url) => `${name} ${(url && chatId(url)) ?? url}`;
const sameChat = (name, url) => c => c.url && chatKey(c.site, c.url) == chatKey(name, url);

/* merges `patch` into the record that `match` finds, or adds one. No await in here, so writers cannot interleave */
function upsert(match, patch, fresh = {}) {
  const list = loadChats();
  let rec = list.find(match);
  if(!rec) list.push((rec = { created: new Date().toISOString(), id: newId(), ...fresh }));
  if(rec.url) rec.conv ??= convId(rec); /* kept when the address changes */
  Object.assign(rec, patch);
  if(rec.url) rec.conv ??= convId(rec);
  saveChats(list);
  return rec;
}

/* a turn the site refused was not answered and will not be: it is typed again when asked again */
function refusedTurn(chat, e, url) {
  if(!(e instanceof SiteRefusal) || chat.resumed) return;
  chat.sent = false;
  const list = loadChats();
  const rec = url && list.find(c => c.url && chatKey(c.site, c.url) == chatKey(c.site, url));
  if(rec?.turn) {
    rec.turn = null;
    saveChats(list);
  }
}

/* true for the address of a chat, not the site's home or a login page */
function isChatUrl(site, href) {
  if(!href || href.replace(/\/$/, '') == site.home.replace(/\/$/, '')) return false;
  const u = new URL(href);
  /* kimi sends its home to the bare root */
  return !LOGIN_RE.test(u.pathname) && !(u.pathname == '/' && !u.search && !u.hash);
}

/* the { id, url } a client may name the chat with, null while the site gives it no address */
function chatRef(site, url) {
  const id = url && isChatUrl(site, url) ? chatId(url) : null;
  return id ? { id, url } : null;
}

/* remember the open chat of a tab (once per URL) and give it its designator in the site's sidebar: the title is
   cb-xxxxxx plus `label`, the session's name, else the session; a title made here follows a changed name.
   A rename that did not stick is tried again after the next reply, three times at most.
   `patch` is merged into the record. Returns { rec, warning } */
async function recordChat(site, name, chat, { session = null, label = null, own = null, noRename = false, conv = null, patch = {} } = {}) {
  const { href } = await chat.pageState();
  if(!isChatUrl(site, href)) return { rec: null };

  const match = c => (conv && convId(c) == conv) || sameChat(name, href)(c);
  let rec = upsert(match, { ...patch, url: href, site: name }, { session, ...(conv ? { conv } : {}), ...(own ? { id: own } : {}) });
  let warning;
  const id = recordId(rec),
    /* also the `cb-xxxxxx name` titles made before 2026-12-28 */
    made = !rec.title || rec.title == id || rec.title == titleFor(id, rec.label ?? rec.session) || rec.title.startsWith(`${id} `),
    title = made ? titleFor(id, label ?? rec.label ?? rec.session ?? session) : rec.title;

  if(label) rec = upsert(match, { label });
  /* a new name: the old rename and its tries do not count */
  if(made && rec.title && rec.title != title) rec = upsert(match, { title, renamed: false, tries: 0 });

  /* a chat the client brought along (adopted) keeps its name */
  if(site.rename && !noRename && !rec.adopted && !rec.renamed && (rec.tries ?? 0) < 3) {
    const r = await chat.rename(title);
    log('chat', r.ok ? 'renamed' : 'rename_failed', { id, title, why: r.why });
    if(!r.ok) warning = `rename: ${r.why}`;
    rec = upsert(match, { title, tries: (rec.tries ?? 0) + 1, renamed: r.ok, why: r.ok ? undefined : r.why });
  }

  log('chat', 'recorded', { id, url: href });
  return { rec, warning };
}

/* the turns the bridge typed and read, one file per conversation */
const itemsFile = conv => `${CHATS_DIR}/items/${conv}.json`;

function loadItems(conv) {
  try {
    return JSON.parse(loadFile(itemsFile(conv)) ?? '[]');
  } catch(e) {
    return [];
  }
}

const item = (conv, at, role, text) => ({ id: `msg_${hash(`${conv} ${at} ${text}`)}`, type: 'message', status: 'completed', role, content: [role == 'assistant' ? { type: 'output_text', text, annotations: [] } : { type: 'input_text', text }] });

function addItems(conv, messages) {
  const items = loadItems(conv);
  for(const m of messages) items.push(item(conv, items.length, m.role == 'tool' ? 'user' : m.role, line(m)));
  replaceFile(itemsFile(conv), JSON.stringify(items));
}

/* the journal of a watched chat (watch.js), changed with `use` and saved; no await in here, so writers cannot
   interleave. `use` returns { save, value } */
const journalFile = conv => `${CHATS_DIR}/watch/${conv}.json`;

function withJournal(conv, use) {
  let j;
  try {
    j = JSON.parse(loadFile(journalFile(conv)));
  } catch(e) {}
  const fresh = !j;
  j ??= journal.newJournal();
  const { save, value } = use(j);
  if(save || fresh) replaceFile(journalFile(conv), JSON.stringify(j));
  return value;
}

const unixNow = () => Math.floor(now() / 1000);

/* ---- a chat named by the client (x-chat-bridge-chat), see doc/DESIGN.md, "Binding a chat" ---- */

/* what the header value names: { url, conv, ref, model, fresh }. url null and not fresh = look in the sidebar */
function resolveChat(value, name) {
  const site = ACTIVE[name];
  const bad = why => new BridgeError('invalid_chat', `x-chat-bridge-chat: ${why}`);
  if(value == 'new') return { fresh: true, url: null };

  if(/^https?:/.test(value)) {
    const u = new URL(value);
    if(u.host != site.host) throw bad(`${value} is not a chat of ${name}`);
    if(!chatRef(site, value) || !/\d/.test(chatId(value))) throw bad(`${value} is not the address of a chat`);
    const rec = loadChats().find(sameChat(name, value));
    return { url: value, ref: value, conv: rec ? convId(rec) : null };
  }

  const list = loadChats();
  if(value.startsWith('conv_')) {
    const rec = list.find(c => convId(c) == value);
    if(!rec) throw new BridgeError('chat_not_found', `no conversation ${value}`);
    if(rec.site && rec.site != name) throw bad(`${value} is a chat of ${rec.site}`);
    return { url: rec.url ?? null, ref: rec.url ?? value, conv: value, fresh: !rec.url };
  }

  /* a session started over has several records of its name: the newest */
  const rec = list.findLast(c => c.site == name && c.url && (recordId(c) == value || chatId(c.url) == value));
  if(rec) return { url: rec.url, ref: recordId(rec), conv: convId(rec) };
  return { url: chatAddress(site, value), ref: value, conv: null };
}

/* { name (site), url (null: in the sidebar), ref } of the chat named by --url or --id */
function chatTarget({ id, url, site }) {
  if(!id == !url) throw new Error('name the chat with one of --id NAME or --url URL');
  if(site && !ACTIVE[site]) throw new Error(`unknown site ${site}`);

  if(url) {
    let host;
    try {
      host = new URL(url).host;
    } catch(e) {}
    const name = Object.keys(ACTIVE).find(n => ACTIVE[n].host == host);
    if(!name) throw new Error(`--url ${url}: no site has this host`);
    if(site && site != name) throw new Error(`--url ${url} is a chat of ${name}, not of ${site}`);
    return { name, url, ref: url };
  }

  const found = loadChats().filter(c => c.url && ACTIVE[c.site] && (!site || c.site == site) && [recordId(c), convId(c), chatId(c.url), c.title, c.label, c.session].includes(id));
  if(found.length > 1) throw new Error(`--id ${id} names ${found.length} chats, use --url:\n${found.map(c => `  ${c.url}`).join('\n')}`);
  if(found.length) return { name: found[0].site, url: found[0].url, ref: found[0].title ?? recordId(found[0]) };
  if(!site) throw new Error(`no recorded chat "${id}" (see: chats); --site NAME looks for it on that site`);
  return { name: site, url: chatAddress(ACTIVE[site], id), ref: id };
}

/* the address of a chat id on a site, null if the site table has no pattern or `id` is none (a title, say) */
const chatAddress = (site, id) => (site.chat && /^[\w-]{6,}$/.test(id) && /\d/.test(id) && !id.startsWith('cb-') ? site.chat.replace('{id}', id) : null);

const squash = t => String(t ?? '').replace(/\s+/g, ' ').trim();

const callsKey = calls => JSON.stringify(calls.map(c => [c.name, Object.entries(c.arguments ?? {}).sort()]));

/* true if the page reply is the assistant message the client holds */
function sameReply(page, message, tools, rec) {
  if(squash(page) == squash(line(message))) return true;
  if(rec && squash(page) == squash(rec.reply) && line(message) == rec.given) return true; /* cut or converted on the way out */
  if(!message.tool_calls?.length || !tools) return false;
  const want = message.tool_calls.map(t => ({ name: t.function.name, arguments: JSON.parse(t.function.arguments || '{}') }));
  return callsKey(extractCalls(page, tools)) == callsKey(want);
}

/* waits for the turns of an opened chat to stop changing, up to `ms` while `ok` does not hold */
async function settledTurns(chat, ok, ms = 10000) {
  let turns = [],
    prev = null,
    same = 0;

  for(const end = Date.now() + ms; ; await sleep(300)) {
    await chat.scroll();
    turns = await chat.readTurns();
    const key = JSON.stringify(turns);
    same = key == prev ? same + 1 : 0;
    prev = key;
    if((same >= 4 && ok(turns)) || Date.now() >= end) return turns;
  }
}

/* how long a chat is scrolled back through before what is there is taken */
const READ_MS = 240_000;

/* `list` with what an older window `now` adds in front of it: the two are joined where they overlap */
function joinOlder(now, list) {
  const same = (a, b) => a.role == b.role && a.content == b.content;
  const at = (hay, needle, i) => needle.every((t, j) => hay[i + j] && same(hay[i + j], t));

  for(let k = Math.min(now.length, list.length); k > 0; k--) if(at(list, now.slice(-k), 0)) return [...now.slice(0, -k), ...list];
  if(!now.length || list.some((_, i) => at(list, now, i))) return list; /* nothing new in it */
  return [...now, ...list];
}

/* the turns further back than `turns`, scrolled into view until `found` or the start of the chat. A site may drop the
   newer ones meanwhile (deepseek, which keys its messages, and chatgpt, which does not), so they are collected */
async function olderTurns(chat, turns, found) {
  if(!turns.length || found(turns)) return turns;
  const keyed = turns.every(t => t.key != null);
  const all = new Map(turns.map(t => [t.key, t]));
  let list = turns,
    seen = JSON.stringify(turns);
  const end = Date.now() + READ_MS;

  for(let idle = 0; idle < 3 && !found(list); ) {
    if(Date.now() > end) {
      list.incomplete = true;
      break;
    }
    const moved = await chat.scroll(-0.5);
    /* a background tab may draw the new window late, and at the top older turns may still be loading. Within one
       long message nothing changes, so a moved page is not waited for long */
    let now = [];
    for(let i = 0; i < 10; i++) {
      await sleep(250);
      now = await chat.readTurns();
      if(JSON.stringify(now) != seen || (moved && i >= 2)) break;
    }
    /* keys left out between this window and what is known: it was drawn late, go back */
    if(keyed && now.length && Math.max(...now.map(t => t.key)) < list[0].key - 1) {
      await chat.scroll(0.5);
      await sleep(1500);
      now = await chat.readTurns();
    }
    seen = JSON.stringify(now);
    const size = list.length;
    if(keyed) {
      for(const t of now) all.set(t.key, t);
      list = [...all.values()].sort((a, b) => a.key - b.key);
    } else list = joinOlder(now, list);
    const grew = list.length > size;
    idle = moved || grew ? 0 : idle + 1;
  }
  await chat.scroll();
  if(keyed && list.some((t, i) => i && t.key - list[i - 1].key > 1)) list.incomplete = true;
  return list;
}

/* a turn as the client wrote it: without the tool instructions the bridge added to it */
function ownText(role, text) {
  if(role != 'user') return text;
  const end = 'When no tool is needed, answer in plain text.';
  const at = text.startsWith('You are the language-model engine') ? text.indexOf(end) : -1;
  return (at < 0 ? text : text.slice(at + end.length)).replace(/\s*\(Reminder: if you need a tool,[\s\S]*$/, '').trim();
}

/* checks that the opened chat ends where the client's conversation does, else throws chat_ahead or chat_mismatch */
async function verifyChat(chat, expected, rec, tools) {
  const replies = turns => turns.filter(t => t.role == 'assistant');
  const ends = turns => {
    const last = replies(turns).pop();
    return expected ? !!last && sameReply(last.content, expected, tools, rec) : !last;
  };
  let turns = await settledTurns(chat, ends);

  if(ends(turns)) return;
  if(!replies(turns).length) throw new BridgeError('page_changed', 'the chat shows no reply (not loaded, or the reply selector is outdated)');

  const known = t => !!expected && t.role == 'assistant' && sameReply(t.content, expected, tools, rec);
  turns = await olderTurns(chat, turns, list => list.some(known));
  let i = turns.length;
  while(i-- > 0) if(known(turns[i])) break;
  if(expected && i < 0) throw new BridgeError('chat_mismatch', 'the chat does not contain the last reply of this conversation');

  throw new BridgeError('chat_ahead', 'the chat has turns this conversation does not know', { turns: turns.slice(i + 1).map(({ role, content }) => ({ role, content })) });
}

/* what the bridge counts per site, kept in $CHAT_BRIDGE_STATE (default ~/.cache/chat-bridge/state.json) together
   with the cooldowns, so a restart forgets neither:
     { version: 1, month: '2026-11', sites: { NAME: {
         requests, ok, failed, refusals: { kind: n }, promptChars, replyChars, tokens (estimated),
         lat: [ms of the last 20 answers], lastOk, lastError: { kind, message, at },
         sent: messages since the last limit (or the start), learned: { budget, windowSec } } },
       cooldowns: { NAME: { until, kind, message, retry } } }
   `learned.budget` is what the site took before it refused: the messages sent since the previous refusal (a
   fresh install knows nothing until a site has refused once); `windowSec` the reset time its notice named. */
const STATE_FILE = getenv('CHAT_BRIDGE_STATE') || `${getenv('HOME') ?? '.'}/.cache/chat-bridge/state.json`;
const monthOf = (t = Date.now()) => new Date(t).toISOString().slice(0, 7);
const LAT_KEEP = 20;

class Stats {
  data = { version: 1, month: monthOf(), sites: {}, cooldowns: {} };

  constructor(file = STATE_FILE) {
    this.file = file;
    try {
      const d = JSON.parse(loadFile(file) ?? 'null');
      if(d?.version == 1) this.data = d;
    } catch(e) {}
    this.#roll();
  }

  /* a new month starts the counters again, the learned limits stay */
  #roll() {
    const m = monthOf();
    if(this.data.month == m) return;
    for(const s of Object.values(this.data.sites)) Object.assign(s, { requests: 0, ok: 0, failed: 0, refusals: {}, promptChars: 0, replyChars: 0, tokens: 0 });
    this.data.month = m;
  }

  site(name) {
    this.#roll();
    return (this.data.sites[name] ??= { requests: 0, ok: 0, failed: 0, refusals: {}, promptChars: 0, replyChars: 0, tokens: 0, lat: [], lastOk: null, lastError: null, sent: 0, learned: null });
  }

  /** one finished request: ok, or the refusal kind / 'error' */
  record(name, { ok, ms, promptChars = 0, replyChars = 0, kind, message }) {
    const s = this.site(name);
    s.requests++;
    s.promptChars += promptChars;
    s.replyChars += replyChars;
    s.tokens += Math.ceil(promptChars / 4) + Math.ceil(replyChars / 4);

    if(ok) {
      s.ok++;
      s.sent++;
      if(s.lastCheck && !s.lastCheck.ok) delete s.lastCheck; /* it answers a request again: the failed check is stale */
      s.lastOk = new Date().toISOString();
      s.lat.push(ms);
      if(s.lat.length > LAT_KEEP) s.lat.shift();
    } else {
      s.failed++;
      s.refusals[kind] = (s.refusals[kind] ?? 0) + 1;
      s.lastError = { kind, message: String(message ?? '').slice(0, 200), at: new Date(now()).toISOString() };
    }
    this.save();
  }

  /** the site refused with a limit: what it took since the last one is its budget, the notice's time its window */
  limited(name, retry) {
    const s = this.site(name);
    if(s.sent > 0) s.learned = { budget: s.sent, ...(retry ? { windowSec: Math.round(retry) } : s.learned?.windowSec ? { windowSec: s.learned.windowSec } : {}) };
    s.sent = 0;
    this.save();
  }

  median(name) {
    const l = [...(this.data.sites[name]?.lat ?? [])].sort((a, b) => a - b);
    return l.length ? l[l.length >> 1] : null;
  }

  setCooldown(name, c) {
    if(c) this.data.cooldowns[name] = { until: c.until, kind: c.err.kind, message: c.err.message, retry: c.err.retry };
    else delete this.data.cooldowns[name];
    this.save();
  }

  save() {
    try {
      mkdir(this.file.replace(/\/[^\/]*$/, ''), 0o755);
      const f = fopen(`${this.file}.tmp`, 'w');
      f.puts(JSON.stringify(this.data));
      f.close();
      rename(`${this.file}.tmp`, this.file);
    } catch(e) {}
  }
}

class Bridge {
  pool = new Map(); /* site name -> Chat[] of tabs we own */
  opening = new Map(); /* site name -> tabs being created */
  waiters = [];
  holders = new Map(); /* lock key -> how many hold or wait for it */
  seen = new Map(); /* watched conv -> { sig, since }: its last turn and when it changed */
  cooldown = new Map(); /* site name -> { until (ms), err } for a refusing site */
  sticky = new Map(); /* x-session-id -> the site that last answered it (auto routing keeps a conversation on one site) */
  #browser;
  #taken = new Set(); /* tabs taken over */
  #opening = Promise.resolve();
  #closing = Promise.resolve();
  #gone = new Set(); /* targets closed, Chrome may list one a little longer */

  constructor(o) {
    this.o = o;
    this.stats = new Stats();

    /* a limit that was still running when the bridge stopped */
    for(const [name, c] of Object.entries(this.stats.data.cooldowns))
      if(c.until > now() && ACTIVE[name]) this.cooldown.set(name, { until: c.until, err: new SiteRefusal(c.kind, c.message, c.retry) });
      else this.stats.setCooldown(name, null);
  }

  url(path) {
    return `http://${this.o.host}:${this.o.port}${path}`;
  }

  /* chrome builds the ws urls from the Host: header, which may lack the port or be mangled (an IPv6 address):
     use the address the browser was reached at */
  ws(u) {
    return u.replace(/^ws:\/\/[^\/]+/, `ws://${this.o.host}:${this.o.port}`);
  }

  /* whether the browser behind the websocket `url` is process `pid` */
  async isPid(url, pid) {
    const cdp = new CDP();
    try {
      await cdp.open(url);
      const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
      return processInfo.some(p => p.type == 'browser' && p.id == pid);
    } catch(e) {
      return false;
    } finally {
      cdp.close();
    }
  }

  /* points --host and --port at the bridge's own browser, found or started. Asked before every use: once that
     process is gone, another browser may answer on its port */
  async useOwn() {
    if(this.o.attach || (this.own && profilePid(this.own.profile) == this.own.pid)) return;
    this.finding ??= ownBrowser({ profile: this.o.profile, first: this.o.port, isPid: (url, pid) => this.isPid(url, pid) })
      .then(
        at => {
          this.own = at;
          Object.assign(this.o, { host: at.host, port: at.port });
          console.log(`chat-bridge: ${at.launched ? 'started' : 'using'} ${at.version} on ${at.host}:${at.port}, profile ${at.profile}`);
        },
        e => {
          throw new BridgeError('no_browser', e.message);
        },
      )
      .finally(() => (this.finding = null));
    await this.finding;
  }

  /* the browser in use, for /health and /providers; null before the first use of an own one */
  browserStatus() {
    if(this.o.attach) return { host: this.o.host, port: this.o.port, attached: true };
    if(!this.own) return null;
    const { host, port, pid, version, profile, launched } = this.own;
    return { host, port, pid, version, profile, launched, running: profilePid(profile) == pid };
  }

  async browserJson(path) {
    await this.useOwn();
    try {
      return await (await fetch(this.url(path))).json();
    } catch(e) {
      throw unreachable(`${this.o.host}:${this.o.port}: ${e.message}`);
    }
  }

  async tabs() {
    return (await this.browserJson('/json')).filter(t => t.type == 'page');
  }

  locks = new Map(); /* chat URL -> the end of its queue */

  /* one request at a time per named chat; returns the release */
  async lock(key) {
    const prev = this.locks.get(key);
    let done;
    this.locks.set(key, new Promise(r => (done = r)));
    this.holders.set(key, (this.holders.get(key) ?? 0) + 1);
    await prev;
    return () => (this.holders.set(key, this.holders.get(key) - 1), done());
  }

  /* someone holds or waits for the lock of `key` */
  locked(key) {
    return !!this.holders.get(key);
  }

  siteOf(tab) {
    let host;
    try {
      host = new URL(tab.url).host;
    } catch(e) {}
    return Object.entries(ACTIVE).find(([, s]) => s.host == host);
  }

  /* the browser a tab record belongs to */
  browserKey() {
    return `${this.o.host}:${this.o.port}`;
  }

  /* writes down which chat the tab of `chat` shows, for which session, see doc/DESIGN.md "Sessions, chats and tabs" */
  async track(chat, name) {
    if(!chat.targetId || chat.cdp.closed) return;
    try {
      const { href } = await chat.pageState();
      saveTab(TABS_DIR, { browser: this.browserKey(), target: chat.targetId, site: name, session: chat.session, url: href ?? null, foreign: chat.foreign, pid: ownPid() });
      log('tab', 'recorded', { site: name, target: chat.targetId, session: chat.session, foreign: chat.foreign || undefined });
    } catch(e) {
      log('error', 'tab_not_noted', { message: e.message });
      console.log(`chat-bridge: tab not noted: ${e.message}`);
    }
  }

  /* the tab of a session, busy on return: the one it has, else the recorded one or one showing its chat, else a free
     or new one. It does not count against --max */
  async acquireSession(name, url, session) {
    if(!this.pool.has(name)) this.pool.set(name, []);
    const pool = this.pool.get(name);
    for(;;) {
      for(let i = pool.length; i-- > 0; ) if(pool[i].cdp.closed) pool.splice(i, 1);
      let chat = pool.find(c => c.session == session);
      if(chat?.busy) {
        await new Promise(r => this.waiters.push(r));
        continue;
      }
      if(!chat) {
        const pages = await this.tabs();
        const records = reconcile(TABS_DIR, this.browserKey(), pages);
        const target = sessionTab({ records, pages, site: name, session, url, pid: ownPid() });
        chat = pool.find(c => !c.busy && !c.session && (target ? c.targetId == target : !c.boundUrl));
        if(!chat) {
          if(target) {
            chat = await this.attach(pages.find(p => p.id == target), ACTIVE[name]);
            chat.targetId = target;
            /* a tab taken over by the process before a restart stays the person's */
            if(records.find(r => r.target == target)?.foreign) {
              chat.foreign = true;
              this.#taken.add(target);
            }
          } else chat = (await this.takeIdle(name)) ?? (await this.open(name));
          pool.push(chat);
        }
      }
      chat.session = session;
      chat.busy = true;
      await this.track(chat, name);
      return chat;
    }
  }

  async attach(tab, site) {
    const cdp = new CDP();
    await cdp.open(this.ws(tab.webSocketDebuggerUrl));
    await cdp.send('Runtime.enable');
    /* the page believes it has focus, so no need to raise the window and
       steal the user's keyboard focus */
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    return new Chat(site, cdp, this.o);
  }

  /* a tab on the chat a CLI command names with --url or --id: one that shows it, else a new one */
  async target({ id, url, site }) {
    const t = chatTarget({ id, url, site });
    const want = t.url && chatId(t.url);
    const tab = (await this.tabs()).find(x => (this.siteOf(x) ?? [])[0] == t.name && (x.url == t.url || (want && chatId(x.url) == want)));
    if(tab) return this.attach(tab, ACTIVE[t.name]);
    const chat = await this.open(t.name);
    /* a site's home or another page that is no chat: nothing to look for in the sidebar */
    if(t.url && !want) {
      await chat.cdp.send('Page.navigate', { url: t.url });
      await sleep(800);
      return chat;
    }
    await chat.openChat(t.url, t.ref);
    await settledTurns(chat, turns => turns.length > 0);
    return chat;
  }

  /* an open tab of the site that nobody uses, taken over for a session: no tab of this or another live bridge,
     nothing typed into it, no reply being written. null if there is none. Such a tab is never closed (foreign) */
  async takeIdle(name) {
    for(const tab of await this.tabs()) {
      if((this.siteOf(tab) ?? [])[0] != name || this.#taken.has(tab.id)) continue;
      if([...this.pool.values()].flat().some(c => c.targetId == tab.id)) continue;
      if(loadTabs(TABS_DIR).some(r => r.browser == this.browserKey() && r.target == tab.id && r.pid != ownPid() && alive(r.pid))) continue;
      this.#taken.add(tab.id); /* before the first await: two sessions must not get the same one */
      const chat = await this.attach(tab, ACTIVE[name]);
      chat.targetId = tab.id;
      chat.foreign = true;
      chat.dirty = true; /* it shows whatever the person left there */
      log('tab', 'taken', { site: name, target: tab.id });
      if((await chat.hasDraft()) || (await chat.readReply()).busy) {
        chat.cdp.close();
        this.#taken.delete(tab.id);
        continue;
      }
      return chat;
    }
    return null;
  }

  /* a tab for a chat: by default a blank tab that is already open gets
     navigated, and only when there is none a background tab is created
     (CDP cannot place a created tab in a given window, and some browsers
     open a new window for it); with --new-tabs one is always created.
     Same profile, so logged in */
  async open(name) {
    const prev = this.#opening;
    let done;
    this.#opening = new Promise(r => (done = r));
    await prev;
    try {
      return await this.#open(name);
    } finally {
      done();
    }
  }

  async #open(name) {
    if(!this.o.newTabs) {
      const owned = new Set([...this.pool.values()].flat().map(c => c.targetId));
      for(const r of loadTabs(TABS_DIR)) if(r.browser == this.browserKey() && r.pid != ownPid() && alive(r.pid)) owned.add(r.target);
      const spare = (await this.tabs()).find(t => !owned.has(t.id) && BLANK_RE.test(t.url));
      if(spare) {
        const chat = await this.attach(spare, ACTIVE[name]);
        chat.targetId = spare.id;
        chat.borrowed = true;
        log('tab', 'borrowed', { site: name, target: spare.id });
        await chat.cdp.send('Page.navigate', { url: ACTIVE[name].home });
        return chat;
      }
    }
    if(!this.#browser || this.#browser.closed) {
      const v = await this.browserJson('/json/version');
      this.#browser = new CDP();
      await this.#browser.open(this.ws(v.webSocketDebuggerUrl));
    }
    const { targetId } = await this.#browser.send('Target.createTarget', { url: ACTIVE[name].home, newWindow: false, background: true });
    const tab = (await this.tabs()).find(t => t.id == targetId);
    const chat = await this.attach(tab, ACTIVE[name]);
    chat.targetId = targetId;
    log('tab', 'opened', { site: name, target: targetId });
    return chat;
  }

  /* a free chat for the request: one already holding its history, else
     any idle one (reset to a fresh chat), else a new tab up to --max,
     else wait for one to be released */
  async acquire(name, messages, model = null, url = null, session = null) {
    if(!ACTIVE[name]) throw new Error(`unknown model, use one of: ${Object.keys(ACTIVE).join(', ')}`);
    if(session) return this.acquireSession(name, url, session);
    const drafts = new Set(); /* tabs left alone, a person typed there */
    for(;;) {
      if(!this.pool.has(name)) this.pool.set(name, []);
      const pool = this.pool.get(name); /* same array throughout, open() awaits */
      for(let i = pool.length; i-- > 0; ) if(pool[i].cdp.closed) pool.splice(i, 1);
      /* the tab of a session serves only a request for its chat */
      const free = pool.filter(c => !c.busy && !drafts.has(c) && (!c.session || (url && c.boundUrl && chatKey(name, c.boundUrl) == chatKey(name, url))));
      /* the chat holding the history, else an idle one that already has the model, else any idle one; a tab holding
         a named chat only when no other can be had */
      const plain = free.filter(c => !c.boundUrl);
      let chat = url ? free.find(c => c.boundUrl && chatKey(name, c.boundUrl) == chatKey(name, url)) : (plain.find(c => c.continues(messages, model)) ?? plain.find(c => c.model === model) ?? plain[0]);
      if(!chat && url) {
        /* a tab already on the chat, before any other: it never gets a second one. The own tab first: only it holds a
           prompt the site refused */
        const showing = new Set((await this.tabs()).filter(p => chatId(p.url) && chatId(p.url) == chatId(url)).map(p => p.id));
        chat = plain.find(c => !c.busy && showing.has(c.targetId));
        if(!chat && (chat = await this.takeShowing(name, url))) pool.push(chat);
        chat ??= plain.find(c => !c.busy);
      }
      if(!chat && pool.filter(c => !c.session).length + (this.opening.get(name) ?? 0) < this.o.max) {
        this.opening.set(name, (this.opening.get(name) ?? 0) + 1);
        try {
          chat = await this.open(name);
        } finally {
          this.opening.set(name, this.opening.get(name) - 1);
        }
        pool.push(chat);
        await this.track(chat, name);
      }
      chat ??= free.find(c => !c.busy); /* one may have been taken during an await */
      if(chat) {
        chat.busy = true;
        /* the tab of the asked chat is taken as it is, sending there says input_busy */
        const own = url ? chat.boundUrl && chatKey(name, chat.boundUrl) == chatKey(name, url) : chat.continues(messages, model);
        if(own || !(await chat.hasDraft())) return chat;
        chat.busy = false;
        drafts.add(chat);
        continue;
      }
      if(drafts.size && pool.every(c => drafts.has(c))) throw inputBusy();
      await new Promise(r => this.waiters.push(r));
    }
  }

  /* an open tab showing the chat at `url` that is not in the pool: one a command or an earlier bridge left there. None
     of another live bridge or of a session. null if there is none */
  async takeShowing(name, url) {
    const want = chatId(url);
    if(!want) return null;
    const pages = await this.tabs();
    const records = new Map(reconcile(TABS_DIR, this.browserKey(), pages).map(r => [r.target, r]));
    const held = new Set([...this.pool.values()].flat().map(c => c.targetId));
    const tab = pages.find(p => {
      const r = records.get(p.id);
      return (this.siteOf(p) ?? [])[0] == name && chatId(p.url) == want && !held.has(p.id) && !this.#taken.has(p.id) && !r?.session && (!r || r.pid == ownPid() || !alive(r.pid));
    });
    if(!tab) return null;
    this.#taken.add(tab.id); /* before the next await: two requests must not get the same one */
    const chat = await this.attach(tab, ACTIVE[name]);
    chat.targetId = tab.id;
    chat.foreign = true; /* never closed: the bridge cannot tell whose it is */
    chat.boundUrl = tab.url;
    log('tab', 'taken', { site: name, target: tab.id });
    return chat;
  }

  /* close the tabs this bridge opened */
  async closeAll() {
    for(const pool of this.pool.values())
      for(const c of pool) await this.dispose(c);
  }

  /* true while a request holds a tab or waits for one */
  busy() {
    return !!this.waiters.length || [...this.pool.values()].flat().some(c => c.busy);
  }

  /* before a restart: session tabs stay open for the next process, the others go as on shutdown */
  async handOver() {
    for(const pool of this.pool.values())
      for(const c of pool)
        if(c.session) c.cdp.close();
        else await this.dispose(c);

    this.#browser?.close();
  }

  /* close a tab the bridge created; a borrowed one goes back to blank */
  async dispose(chat) {
    if(await chat.hasDraft()) return; /* the tab stays, with what was typed into it */
    if(chat.foreign) return this.closeTab(chat);
    if(chat.borrowed) {
      dropTab(TABS_DIR, chat.targetId);
      await chat.cdp.send('Page.navigate', { url: 'about:blank' }).catch(() => {});
    }
    else await this.closeTab(chat);
  }

  /* closes a tab of the bridge, never the browser's last one (an attached browser would end with it): that one goes
     blank. One at a time, so two closings do not both see the other's tab */
  closeTab(chat) {
    log('tab', 'closed', { target: chat.targetId, foreign: chat.foreign || undefined });
    if(chat.targetId) dropTab(TABS_DIR, chat.targetId);
    if(chat.foreign) {
      this.#taken.delete(chat.targetId);
      chat.cdp.close();
      return Promise.resolve();
    }
    return (this.#closing = this.#closing.then(async () => {
      const others = await this.tabs().then(l => l.some(t => t.id != chat.targetId && !this.#gone.has(t.id)), () => true);
      if(others) {
        this.#gone.add(chat.targetId);
        return this.#browser?.send('Target.closeTarget', { targetId: chat.targetId });
      }
      await chat.cdp.send('Page.navigate', { url: 'about:blank' });
      chat.cdp.close();
    }).catch(() => {}));
  }

  release(chat) {
    chat.busy = false;
    log('tab', 'released', { target: chat.targetId, session: chat.session });
    if(chat.retired) {
      for(const pool of this.pool.values()) {
        const i = pool.indexOf(chat);
        if(i >= 0) pool.splice(i, 1);
      }
      this.dispose(chat);
    }
    for(const r of this.waiters.splice(0)) r();
  }

  /* a site that refused, until it is worth asking again */
  cooling(name) {
    const c = this.cooldown.get(name);
    if(c && c.until > now()) return c;
    if(c) this.stats.setCooldown(name, null);
    this.cooldown.delete(name);
  }

  refused(name, err) {
    log('route', 'refused', { site: name, kind: err.kind, retry: err.retry });
    if(err.retry) {
      const c = { until: now() + err.retry * 1000, err };
      this.cooldown.set(name, c);
      this.stats.setCooldown(name, c);
    }
    if(err.kind == 'rate_limit') this.stats.limited(name, err.retry);
    if(err.kind == 'rate_limit') this.retire(name);
  }

  /* close the tabs of a site that hit its message limit: they cannot
     receive a prompt until it resets, and nothing in the tab can fix that.
     (A tab that can still take a prompt is never closed, nor one waiting
     for the user to log in or accept a dialog; a tab still answering a
     request is closed once released, see release().) */
  async retire(name) {
    const pool = this.pool.get(name) ?? [];

    for(let i = pool.length; i-- > 0; ) {
      const c = pool[i];
      if(c.busy) {
        c.retired = true;
        continue;
      }
      pool.splice(i, 1);
      await this.closeTab(c);
    }
  }

  /* one site's health for /v1/providers: healthy, rate_limited, logged_out or billing_guard */
  status(id) {
    const c = this.cooling(id);
    if(ACTIVE[id].billing == 'metered' && !this.o.allowPaid) return 'billing_guard';
    if(c) return c.err.kind == 'login' ? 'logged_out' : 'rate_limited';
    if(this.broken(id)) return 'invalid';
    return 'healthy';
  }

  /* the last `check` of the site failed less than an hour ago and no request has worked since: its selectors are
     probably out of date, so auto routing leaves it out (a request to it by name still goes through) */
  broken(id) {
    const k = this.stats.data.sites[id]?.lastCheck;
    return !!k && !k.ok && now() - Date.parse(k.at) < 3600_000;
  }

  /**
   * Selector self-test of one site: a fresh chat, the input found, a fixed prompt taken, a reply read. It sends one
   * real prompt, so it costs a message of the site's quota. The result is kept in the stats (lastCheck) and shows in
   * /v1/providers and the site's status. { site, ok, stage, ms, error?, reply?, skipped? }; stage is where it stopped:
   * input, send, reply or done.
   */
  async check(name) {
    const site = ACTIVE[name];
    if(!site) return { site: name, ok: false, stage: 'input', ms: 0, error: 'unknown site' };
    if(site.billing == 'metered' && !this.o.allowPaid) return { site: name, ok: false, skipped: 'billing_guard', stage: 'input', ms: 0 };
    const c = this.cooling(name);
    if(c) return { site: name, ok: false, skipped: c.err.kind, stage: 'input', ms: 0, error: c.err.message };

    const t0 = Date.now();
    const r = { site: name, ok: false, stage: 'input', ms: 0 };
    let chat;

    try {
      chat = await this.acquire(name, [{ role: 'user', content: CHECK_PROMPT }]);
      await chat.newChat();
      await chat.waitInput();
      r.stage = 'send';
      let text = '';
      for await (const t of chat.ask(CHECK_PROMPT)) {
        r.stage = 'reply';
        text = t;
      }
      if(!text.trim()) throw new Error('the reply selector matched no text');
      r.ok = true;
      r.stage = 'done';
      r.reply = text.trim().slice(0, 80);
    } catch(e) {
      r.error = e.message;
      if(/no reply seen/.test(e.message)) r.stage = 'reply'; /* the prompt was taken, nothing matched the reply selector */
      if(e instanceof SiteRefusal) {
        r.kind = e.kind;
        this.refused(name, e);
      }
      if(chat) chat.history = [];
    } finally {
      if(chat) this.release(chat);
    }

    r.ms = Date.now() - t0;
    this.stats.site(name).lastCheck = { ok: r.ok, at: new Date(now()).toISOString(), ms: r.ms, stage: r.stage, ...(r.error ? { error: r.error.slice(0, 200) } : {}) };
    this.stats.save();
    return r;
  }

  /* what is left of the learned budget: { limit, remaining, pct } or null while the site never refused */
  budget(id) {
    const s = this.stats.data.sites[id];
    const limit = s?.learned?.budget;
    if(!limit) return null;
    const remaining = Math.max(0, limit - s.sent);
    return { limit, remaining, pct: Math.round((100 * remaining) / limit) };
  }

  /* GET /v1/usage: the month's ledger in the shape of a freellmapi gateway, tokens estimated */
  usage() {
    const d = this.stats.data;
    const sites = Object.entries(d.sites).filter(([id]) => ACTIVE[id]);
    const next = new Date(`${d.month}-01T00:00:00Z`);
    next.setUTCMonth(next.getUTCMonth() + 1);

    return {
      object: 'usage',
      source: 'chat-bridge',
      month: d.month,
      requests: sites.reduce((n, [, s]) => n + s.requests, 0),
      tokens: sites.reduce((n, [, s]) => n + s.tokens, 0),
      tokens_estimated: true,
      resetsAt: next.toISOString(),
      byPlatform: sites.map(([platform, s]) => ({ platform, requests: s.requests, tokens: s.tokens })),
      byKey: [],
    };
  }

  /* GET /v1/providers: health of every site */
  providers() {
    const providers = Object.keys(ACTIVE).map(id => {
      const s = this.stats.site(id);
      const c = this.cooling(id);
      const b = this.budget(id);
      const pool = this.pool.get(id) ?? [];

      return {
        platform: id,
        name: ACTIVE[id].name ?? id,
        status: this.status(id),
        keys: 1,
        ...(c ? { resume_at: new Date(c.until).toISOString() } : {}),
        ...(b ? { requests_remaining_pct: b.pct } : {}),
        last_error: s.lastError ? `${s.lastError.kind}: ${s.lastError.message}` : null,
        tabs: { open: pool.length, busy: pool.filter(t => t.busy).length },
        ...(s.lastCheck ? { check: s.lastCheck } : {}),
        median_ms: this.stats.median(id),
        success_rate: s.requests ? Math.round((1000 * s.ok) / s.requests) / 1000 : null,
      };
    });
    const counts = { healthy: 0, rate_limited: 0, invalid: 0, unknown: 0 };
    for(const p of providers) counts[p.status] = (counts[p.status] ?? 0) + 1;

    return { object: 'list', source: 'chat-bridge', counts, providers, browser: this.browserStatus() };
  }

  /* GET /v1/quota-forecast: a pool per site whose limit was learned from a refusal */
  forecast() {
    const pools = [];

    for(const id of Object.keys(ACTIVE)) {
      const b = this.budget(id);
      if(!b) continue;
      const c = this.cooling(id);
      pools.push({ platform: id, pool: id, limit: b.limit, used: b.limit - b.remaining, remaining: b.remaining, remaining_pct: b.pct, reset_at: c ? new Date(c.until).toISOString() : null, low_balance: b.pct <= 20, seconds_until_reset: c ? Math.max(0, Math.round((c.until - now()) / 1000)) : null, rate_per_min: null, estimated_exhaustion_at: null, learned: true });
    }

    return { object: 'quota_forecast', source: 'chat-bridge', generated_at: new Date().toISOString(), low_balance_threshold: { pct: 0.2, absolute: 0, absolute_min_limit: 0 }, pools };
  }

  /**
   * The sites that can take a request now, best first, for `auto` and `auto:AXIS`. Ready sites only (not on
   * cooldown, not logged out, not billing-guarded), tool-capable ones when the request has tools. The score mixes
   * what the bridge measured (reliability: the share of good answers with a prior; speed: the median latency) with
   * the static `rank` of a site (doc/PROVIDERS.md verdicts); `cheap` prefers the site used least this month, so the
   * free quotas wear evenly. A conversation stays on its site (x-session-id) while the site is ready.
   */
  route(axis, { tools = false, session = null, vision = false } = {}) {
    const ids = Object.keys(ACTIVE).filter(id => this.status(id) == 'healthy' && ACTIVE[id].auto !== false && (!tools || ACTIVE[id].capabilities?.tools !== false) && (!vision || ACTIVE[id].capabilities?.vision));
    const ranks = Object.values(ACTIVE).map(s => s.rank ?? 9);
    const worst = Math.max(...ranks);
    const W = { smart: [0.2, 0.1, 0.7, 0], fast: [0.2, 0.7, 0.1, 0], reliable: [0.7, 0.15, 0.15, 0], cheap: [0.1, 0, 0, 0.9], balanced: [0.4, 0.2, 0.4, 0] }[axis] ?? [0.4, 0.2, 0.4, 0];

    const score = id => {
      const s = this.stats.site(id);
      const med = this.stats.median(id);
      const reliability = (s.ok + 1) / (s.requests + 2);
      const speed = med == null ? 0.5 : 1 / (1 + med / 20000);
      const smart = 1 - ((ACTIVE[id].rank ?? 9) - 1) / worst;
      const cheap = 1 / (1 + s.requests / 50);
      return W[0] * reliability + W[1] * speed + W[2] * smart + W[3] * cheap;
    };

    const order = ids.sort((a, b) => score(b) - score(a) || (ACTIVE[a].rank ?? 9) - (ACTIVE[b].rank ?? 9));
    const home = session && this.sticky.get(session);
    return home && order.includes(home) ? [home, ...order.filter(id => id != home)] : order;
  }

  models() {
    return [...this.siteModels(), ...this.autoModels()];
  }

  /* auto and auto:AXIS: the bridge picks the site (route) */
  autoModels() {
    const ready = Object.keys(ACTIVE).filter(id => this.status(id) == 'healthy');
    const tools = ready.some(id => ACTIVE[id].capabilities?.tools !== false);
    const names = { auto: 'Auto (balanced)', 'auto:smart': 'Auto, smartest first', 'auto:fast': 'Auto, fastest first', 'auto:reliable': 'Auto, most reliable first', 'auto:cheap': 'Auto, least used first', 'auto:balanced': 'Auto, balanced' };

    return Object.entries(names).map(([id, name]) => ({
      id,
      object: 'model',
      owned_by: 'chat-bridge',
      name,
      billing: 'free',
      available: ready.length > 0,
      execution_status: ready.length ? 'ready' : 'exhausted',
      supported_parameters: ['temperature', 'max_tokens', 'stream', ...(tools ? ['tools', 'tool_choice'] : [])],
      capabilities: { tools, vision: false, reasoning: false, stream: true },
    }));
  }

  siteModels() {
    return Object.keys(ACTIVE).map(id => {
      const c = this.cooling(id);
      const billing = ACTIVE[id].billing ?? 'free';
      const guarded = billing == 'metered' && !this.o.allowPaid;
      const site = ACTIVE[id];
      const name = site.name ?? id;
      const context = site.context ?? null;
      const capabilities = { tools: true, vision: false, reasoning: false, stream: true, ...site.capabilities };
      const available = !c && !guarded;
      let execution_status = 'ready';
      if(c) execution_status = c.err.kind == 'login' ? 'needsKey' : 'exhausted';
      else if(guarded) execution_status = 'needsKey';
      const supported_parameters = ['temperature', 'max_tokens', 'stream'];
      if(capabilities.tools) supported_parameters.push('tools', 'tool_choice');
      const result = {
        id,
        object: 'model',
        owned_by: 'chat-bridge',
        name,
        billing,
        available,
        execution_status,
        supported_parameters,
        capabilities,
        ...(context !== null ? { context_window: context, context_length: context } : {}),
        ...(site.maxPrompt ? { max_prompt_chars: site.maxPrompt } : {}),
        ...(guarded ? { unavailable: 'billing_guard' } : c ? { unavailable: c.err.kind, resets_at: new Date(c.until).toISOString() } : {})
      };
      return result;
    }).flatMap(m => [m, ...(ACTIVE[m.id].models ?? []).map(x => ({ ...m, id: `${m.id}/${x}`, name: `${m.name} ${x}` }))]);
  }
}

const json = (o, status = 200, headers = {}) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', ...headers } });

/* the OpenAI error shape for a refusing site; clients read the status, `code` and Retry-After */
function refusalResponse(err, retry = err.retry, extra = {}) {
  const f = failure(err);
  if(retry) f.body.error.retry_after = Math.ceil(retry);
  return json(f.body, f.status, { ...(retry ? { 'retry-after': String(Math.ceil(retry)) } : {}), ...extra });
}

/* how much of a growing reply may be sent on while the request has tools: everything before what could be the start
   of a tool call (a `{`, a fence, the label some pages print before it, or the first characters of those, which
   the next poll may complete). The calls themselves are only known once the reply is whole (extractCalls) */
function holdIndex(t) {
  let n = t.length;
  for(const m of ['{', '```', 'tool_call', '<tool_call', '<function', '<\uff5c', 'WRITE_FILE:', 'PATCH_FILE:']) {
    const i = t.indexOf(m);
    if(i >= 0 && i < n) n = i;
  }
  const head = t.slice(0, n);
  if(n == t.length) {
    for(const m of ['```', 'tool_call', '<tool_call', '<function', '<\uff5c', 'WRITE_FILE:', 'PATCH_FILE:']) {
      for(let k = Math.min(m.length - 1, n); k > 0; k--) {
        if(head.endsWith(m.slice(0, k))) return n - k;
      }
    }
    return n;
  }
  return head.trimEnd().length; /* the blank lines before a call are not content */
}

/* max_tokens and stop of a request as a function: text -> { text, finish }. The first stop string ends the reply
   (finish 'stop'), max_tokens cuts at four characters a token (finish 'length') */
function limiter(body) {
  const stops = [].concat(body.stop ?? []).filter(x => typeof x == 'string' && x);
  const max = +(body.max_completion_tokens ?? body.max_tokens);
  const maxChars = max > 0 ? max * 4 : Infinity;
  const limit = text => {
    let finish = null;
    for(const x of stops) {
      const i = text.indexOf(x);
      if(i >= 0) {
        text = text.slice(0, i);
        finish = 'stop';
      }
    }
    if(text.length > maxChars) {
      text = text.slice(0, maxChars);
      finish = 'length';
    }
    return { text, finish };
  };
  limit.hold = Math.max(0, ...stops.map(x => x.length - 1)); /* a stop string may arrive split over two polls */
  return limit;
}

/* the tracked tabs: what each shows, for which session, and whether its bridge still runs */
const tabTable = list => list.map(({ target, site, session, url, pid, at }) => ({ target, site, session, url, pid, alive: alive(pid), at }));

/* a record as GET /v1/chats lists it */
const listed = r => ({ id: recordId(r), conversation: convId(r), model: r.model ?? r.site, site: r.site, title: r.title ?? null, url: r.url ?? null, created: r.created, session: r.session ?? null, renamed: !!r.renamed, ...(r.why ? { why: r.why } : {}) });

/* GET /v1/chats[?model=] */
function listChats(bridge, model) {
  let site = null;
  if(model && !model.startsWith('auto')) {
    const r = resolveModel(model);
    if(r.error) return json({ error: { message: r.error.message, type: 'invalid_request_error', code: r.error.code, param: 'model' } }, r.error.status);
    site = r.site;
  } else if(model && !bridge.models().some(m => m.id == model)) return json({ error: { message: `unknown model "${model}"`, type: 'invalid_request_error', code: 'model_not_found', param: 'model' } }, 404);

  const chats = loadChats().filter(r => (!site || r.site == site) && !(r.url && LOGIN_RE.test(new URL(r.url).pathname)));
  return json({ object: 'list', data: chats.map(listed) });
}

/* a record in the shape of an OpenAI conversation */
function conversation(r) {
  const l = listed(r);
  const metadata = { ...r.metadata };
  for(const k of ['model', 'title', 'url', 'session']) if(l[k]) metadata[k] = String(l[k]);
  return { id: l.conversation, object: 'conversation', created_at: Math.floor(Date.parse(r.created) / 1000), metadata };
}

const badRequest = (message, code = 'invalid_value', status = 400) => json({ error: { message, type: 'invalid_request_error', code, param: null } }, status);

/* metadata of a request body: a plain object of strings, else null */
const stringMap = m => (m && typeof m == 'object' && !Array.isArray(m) && Object.values(m).every(v => typeof v == 'string') ? m : null);

/* gives the chat of record `r` the title on its site; returns why not */
async function retitle(bridge, r, title) {
  if(!ACTIVE[r.site]?.rename || !r.url) return 'the site has no rename';
  const unlock = await bridge.lock(r.url);
  let chat;
  try {
    chat = await bridge.acquire(r.site, [], null, r.url);
    await chat.openChat(r.url, recordId(r));
    const x = await chat.rename(title);
    return x.ok ? null : x.why;
  } catch(e) {
    return e.message;
  } finally {
    if(chat) bridge.release(chat);
    unlock();
  }
}

/* pins or unpins the chat of record `r` in its site's sidebar; returns why not */
async function repin(bridge, r, on) {
  if(!r.url) return 'the chat has no address yet';
  const unlock = await bridge.lock(r.url);
  let chat;
  try {
    const { Chats } = await import('./chats.js');
    chat = await bridge.acquire(r.site, [], null, r.url);
    await chat.openChat(r.url, recordId(r));
    const x = await new Chats(chat.cdp, chat.site).pin(r.url, on);
    return x.ok ? null : x.why;
  } catch(e) {
    return e.message;
  } finally {
    if(chat) bridge.release(chat);
    unlock();
  }
}

/* opens the chat at `url` in a tab, types nothing, and runs use(chat) on it */
async function withChat(bridge, name, url, ref, use) {
  if(ACTIVE[name].billing == 'metered' && !bridge.o.allowPaid) throw new SiteRefusal('billing', `${name} is pay-as-you-go, the bridge refuses it without --allow-paid`);
  const unlock = await bridge.lock(chatKey(name, url));
  let chat;
  try {
    chat = await bridge.acquire(name, [], null, url);
    chat.sent = false;
    chat.phase = 'find';
    const at = await chat.openChat(url, ref);
    return await use(chat, at);
  } catch(e) {
    if(chat?.cdp.closed && !(e instanceof SiteRefusal)) throw unreachable(e.message);
    throw e;
  } finally {
    if(chat) bridge.release(chat);
    unlock();
  }
}

/* the record of a chat the bridge did not make, after seeing that it is there */
function adopt(bridge, name, url) {
  return withChat(bridge, name, url, chatId(url), (chat, at) => upsert(sameChat(name, url), { site: name, url: at, adopted: true }));
}

/* reads the whole chat of record `r` from its page into its items file */
async function readHistory(bridge, r) {
  const conv = convId(r);
  const turns = await withChat(bridge, r.site, r.url, recordId(r), async chat => {
    chat.phase = 'verify';
    const shown = await settledTurns(chat, t => t.length > 0);
    return olderTurns(chat, shown, () => false);
  });
  if(!turns.length) throw new BridgeError('page_changed', 'the chat shows no turn (not loaded, or the reply selector is outdated)');

  const items = turns.map((t, i) => item(conv, i, t.role, ownText(t.role, t.content)));
  replaceFile(itemsFile(conv), JSON.stringify(items));
  return { items, incomplete: !!turns.incomplete };
}

/* the page's turns as the journal holds them: without what the bridge added to a prompt */
const ownTurns = list => list.map(t => ({ role: t.role, text: ownText(t.role, t.content), key: t.key }));

/* brings the journal of `conv` up to the open chat; `shown` = what the page shows now, `growing` = its last turn is
   not complete. A page with nothing in common is scrolled back until it has, or to the start of the chat */
async function syncPage(chat, conv, shown, growing = false) {
  const users = !!chat.site.user;
  let fromStart = shown[0]?.key === 0;

  if(!withJournal(conv, j => ({ value: journal.joins(j, shown, users) }))) {
    const turns = withJournal(conv, j => ({ value: journal.branch(j) }));
    chat.phase = 'verify';
    const older = await olderTurns(chat, await chat.readTurns(), list => journal.joins({ turns }, ownTurns(list), users));
    fromStart = !older.incomplete;
    shown = ownTurns(older);
  }

  const complete = (growing ? shown.slice(0, -1) : shown).filter(t => t.text);
  withJournal(conv, j => ({ save: journal.sync(j, complete, fromStart, unixNow(), users) }));
}

/* one look at a watched chat: its complete turns go into the journal. `first` = the call's first look, which may
   scroll. Returns { held, generating, growing, changed } */
function lookAt(bridge, r, idle, first) {
  const conv = convId(r);
  return withChat(bridge, r.site, r.url, recordId(r), async chat => {
    const shown = ownTurns(first ? await settledTurns(chat, t => t.length > 0) : await chat.readTurns());
    const held = await chat.hasDraft();

    const sig = JSON.stringify(shown.at(-1) ?? null),
      was = bridge.seen.get(conv);
    if(was?.sig != sig) bridge.seen.set(conv, { sig, since: Date.now() });
    const growing = !!shown.length && Date.now() - bridge.seen.get(conv).since < idle * 1000;

    await syncPage(chat, conv, shown, growing);
    return { held, generating: growing, growing, changed: !!was && was.sig != sig };
  });
}

/* GET /v1/conversations/{id}/watch?after=c_N&wait=SEC */
async function watch(bridge, req, url, r) {
  const conv = convId(r);
  const m = /^c_(\d+)$/.exec(url.searchParams.get('after') ?? '');
  if(url.searchParams.has('after') && !m) return badRequest('after is a cursor, c_NUMBER');
  const after = m ? +m[1] : null;
  const wait = Math.min(300, Math.max(0, +(url.searchParams.get('wait') ?? 60) || 0));
  const idle = +req.headers.get('x-chat-bridge-idle') > 0 ? +req.headers.get('x-chat-bridge-idle') : 5;
  if(!r.url) return failed(new BridgeError('chat_not_found', `${conv} has no chat on a site yet`));

  const expired = () => withJournal(conv, j => ({ value: journal.since(j, after) ? null : journal.since(j, null).cursor }));
  const answer = cursor => json({ error: { message: 'the cursor is not one of this chat, use error.cursor', type: 'invalid_request_error', code: 'cursor_expired', cursor } }, 410);
  if(expired() != null) return answer(expired());

  let state = { held: false, generating: false };
  /* a first cursor must not leave out an old last turn only because it was seen for the first time */
  const end = Date.now() + (after == null ? Math.max(wait, idle + 2) : wait) * 1000;
  for(let first = true; ; await sleep(500)) {
    if(bridge.locked(chatKey(r.site, r.url))) state = { ...state, generating: true };
    else
      try {
        state = await lookAt(bridge, r, idle, first);
        first = false;
      } catch(e) {
        return failed(e);
      }
    const found = withJournal(conv, j => ({ value: journal.since(j, after) }));
    if(!found) return answer(expired());
    /* without a cursor only the last turn is waited for: until it sat idle, or is seen to be a new one */
    const settled = after == null && !(state.growing && !state.changed);
    if(found.data.length || settled || Date.now() >= end || req.signal?.aborted) return json({ object: 'list', ...found, input_held: state.held, generating: state.generating });
  }
}

/* a failure of the bridge as a response */
function failed(e) {
  const f = failure(e);
  return json(f.body, f.status, f.retry ? { 'retry-after': String(Math.ceil(f.retry)) } : {});
}

/* the record `id` names: a conv_ id, a designator or a chat id; an unrecorded chat id is adopted when ?model= says
   whose it is. Returns { rec } or { response } */
async function findConversation(bridge, id, model) {
  const site = model ? resolveModel(model).site : null;
  if(model && !site) return { response: badRequest(`unknown model "${model}"`, 'model_not_found', 404) };

  const rec = loadChats().find(c => (!site || c.site == site) && (convId(c) == id || recordId(c) == id || (c.url && chatId(c.url) == id)));
  if(rec) return { rec };

  const url = site ? chatAddress(ACTIVE[site], id) : null;
  if(!url) return { response: badRequest(`no conversation ${id}${site ? '' : ' (a chat the bridge has no record of needs ?model=SITE)'}`, 'not_found', 404) };
  return { rec: await adopt(bridge, site, url) };
}

/* POST /v1/conversations, GET|POST|DELETE /v1/conversations/{id}, GET /v1/conversations/{id}/items */
async function conversations(bridge, req, url) {
  const [, , id, sub, rest] = url.pathname.replace(/^\/v1/, '').split('/'); /* '', 'conversations', id, 'items' */
  const body = req.method == 'POST' ? await req.json().catch(() => null) : {};
  if(!body) return badRequest('invalid JSON');

  if(!id) {
    if(req.method != 'POST') return badRequest('listing is GET /v1/chats', 'not_found', 404);
    if(body.items?.length) return badRequest('items are not supported: the bridge would have to type them into a site', 'unsupported_items');
    const metadata = body.metadata == null ? {} : stringMap(body.metadata);
    if(!metadata) return badRequest('metadata must map strings to strings');
    if(metadata.url) {
      const name = Object.keys(ACTIVE).find(n => metadata.url.startsWith(`${new URL(ACTIVE[n].home).protocol}//${ACTIVE[n].host}/`));
      if(!name || !chatRef(ACTIVE[name], metadata.url)) return badRequest(`${metadata.url} is not the address of a chat`);
      try {
        return json(conversation(await adopt(bridge, name, metadata.url)));
      } catch(e) {
        return failed(e);
      }
    }
    let site = null;
    if(metadata.model) {
      site = resolveModel(metadata.model).site;
      if(!site) return badRequest(`unknown model "${metadata.model}"`, 'model_not_found', 404);
    }
    const conv = `conv_${hash(`${Date.now()} ${Math.random()}`)}`;
    const rec = upsert(c => c.conv == conv, { conv, site, url: null, metadata, ...(metadata.title ? { title: metadata.title } : {}), ...(metadata.model ? { model: metadata.model } : {}), ...(metadata.session ? { session: metadata.session } : {}) });
    return json(conversation(rec));
  }

  if(rest !== undefined) return badRequest('not found', 'not_found', 404);
  let found;
  try {
    found = await findConversation(bridge, decodeURIComponent(id), url.searchParams.get('model'));
  } catch(e) {
    return failed(e);
  }
  if(found.response) return found.response;

  let { rec } = found;
  const conv = convId(rec);
  const match = c => convId(c) == conv;

  if(sub == 'items' && req.method == 'GET') {
    const limit = Math.min(100, Math.max(1, +url.searchParams.get('limit') || 20));
    const after = url.searchParams.get('after');
    let all,
      headers = {};
    if(after || !rec.url) all = loadItems(conv);
    else
      try {
        const { items, incomplete } = await readHistory(bridge, rec);
        all = items;
        if(incomplete) headers = { 'x-chat-bridge-warning': 'the history is incomplete, not all of a long chat could be read' };
      } catch(e) {
        all = loadItems(conv);
        if(e.code != 'browser_unreachable' || !all.length) return failed(e);
        headers = { 'x-chat-bridge-warning': 'the browser is away, this is the copy of an earlier read' };
      }
    if(url.searchParams.get('order') != 'asc') all.reverse();
    const from = after ? all.findIndex(x => x.id == after) + 1 : 0;
    if(after && !from) return badRequest(`no item ${after}`);
    const data = all.slice(from, from + limit);
    return json({ object: 'list', data, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null, has_more: from + limit < all.length }, 200, headers);
  }
  if(sub == 'watch' && req.method == 'GET') return watch(bridge, req, url, rec);
  if(sub !== undefined) return badRequest('not found', 'not_found', 404);

  if(req.method == 'GET') return json(conversation(rec));

  if(req.method == 'DELETE') {
    /* the record and its cached turns only: the chat stays on its site */
    saveChats(loadChats().filter(c => !match(c)));
    remove(itemsFile(conv));
    remove(journalFile(conv));
    return json({ id: conv, object: 'conversation.deleted', deleted: true });
  }

  if(req.method == 'POST') {
    const metadata = stringMap(body.metadata);
    if(!metadata) return badRequest('metadata must map strings to strings');
    const { model, url: address, session, title, pinned, ...own } = metadata; /* model, url and session are the bridge's */
    const warnings = [];
    if(title && title != rec.title) {
      const why = rec.url ? await retitle(bridge, rec, title) : null;
      if(why) warnings.push(`rename: ${why}`);
      else upsert(match, { title, renamed: true });
    }
    if(pinned !== undefined) {
      const why = await repin(bridge, rec, pinned == 'true');
      if(why) warnings.push(`pin: ${why}`);
    }
    /* what was pinned stays listed unless the site now says otherwise */
    const was = warnings.some(w => w.startsWith('pin')) || pinned === undefined ? rec.metadata?.pinned : pinned;
    rec = upsert(match, { metadata: was === undefined ? own : { ...own, pinned: was } });
    return json(conversation(rec), 200, warnings.length ? { 'x-chat-bridge-warning': warnings.join('; ').replace(/[^\x20-\x7e]+/g, ' ') } : {});
  }

  return badRequest('not found', 'not_found', 404);
}

function completions(bridge) {
  return async req => {
    const t0 = Date.now();
    let body;
    try {
      body = await req.json();
    } catch(e) {
      return json({ error: { message: 'invalid JSON' } }, 400);
    }
    const { messages, stream, model = '' } = body;
    const tools = body.tools?.length ? body.tools : null;
    if(!messages?.length) return json({ error: { message: 'messages required' } }, 400);
    /* image, audio and file parts are loaded once; each attempt uploads those of the messages it sends */
    let files = [];
    try {
      if(attachmentParts(messages).length) files = await loadAttachments(messages);
    } catch(e) {
      return json({ error: { message: e.message, type: 'invalid_request_error', code: e.code ?? 'invalid_attachment' } }, 400);
    }

    const limit = limiter(body);
    /* what the harness sees of a request: a view of the reply so far, { text: what may be sent, finish } */
    const view = (t, final) => {
      const v = limit(tools && !final ? t.slice(0, holdIndex(t)) : t);
      return !final && !v.finish && limit.hold ? { text: v.text.slice(0, Math.max(0, v.text.length - limit.hold)), finish: null } : v;
    };
    /* a request's own timeout and idle time (seconds) beat the site's and the bridge's */
    const secs = h => (Number.isFinite(+req.headers.get(h)) && +req.headers.get(h) > 0 ? +req.headers.get(h) : undefined);
    const over = { timeout: secs('x-chat-bridge-timeout'), idle: secs('x-chat-bridge-idle'), inputWait: secs('x-chat-bridge-input-wait') };
    /* the client went away: stop the site's generation (a cancelled request is no failure of the site) */
    let cancelled = false, current = null;
    const cancel = () => {
      cancelled = true;
      current?.interrupt();
    };
    req.signal?.addEventListener('abort', cancel);

    /* one attempt on one site: its Response. ctx.failed says why when the site gave no reply, so the router can try
       the next one (a refusal, a timeout, a prompt too long); ctx.attempts are the sites that failed before it */
    const attempt = async (name, ctx = { attempts: [] }, pick = null) => {
    const via = `${name}/${pick ?? 'default'}`;
    /* the format asked for in the prompt: the request's header, else the site's, else json (doc/SPEC.md, "Tool call formats") */
    const asked = req.headers.get('x-chat-bridge-tool-format');
    const format = asked == 'json' || asked == 'xml' ? asked : ACTIVE[name]?.toolFormat == 'xml' ? 'xml' : 'json';
    /* selftest: try a site whatever its capabilities say */
    const force = req.headers.get('x-chat-bridge-force') == '1';
    const fail = (kind, message) => (ctx.failed = { kind, message });
    if(ACTIVE[name]?.billing == 'metered' && !bridge.o.allowPaid) {
      fail('billing');
      return refusalResponse(new SiteRefusal('billing', `${name} is pay-as-you-go and can cost money, so the bridge refuses it; start the bridge with --allow-paid to use it anyway`));
    }

    const cool = bridge.cooling(name);
    if(cool) {
      fail(cool.err.kind, cool.err.message);
      log('route', 'cooling', { site: name, kind: cool.err.kind, seconds: Math.ceil((cool.until - now()) / 1000) });
      return refusalResponse(cool.err, (cool.until - now()) / 1000, { 'x-routed-via': via });
    }

    let chat, gen, full, fresh, bound, turn, plan, unlock;
    /* the session of a request that names no chat: it has one chat and one tab */
    /* "new" with a session name starts the session over: the new chat is its chat from then on */
    const chatArg = req.headers.get('x-chat-bridge-chat');
    const session = chatArg && chatArg != 'new' ? null : sessionName(ctx.label);
    let ref = null; /* { id, url } of the chat, for error.chat and the headers */
    let designator = null; /* cb-xxxxxx of the recorded chat */
    const release = () => {
      const held = chat,
        done = unlock;
      chat = unlock = null;
      if(!held) return void done?.();
      /* unlocked only when the tab is free, else the next request of this chat opens a second one */
      bridge
        .track(held, name)
        .finally(() => bridge.release(held))
        .finally(() => done?.());
    };
    /* the response of a failure that happened before any reply text */
    const failed = (e, headers = {}) => {
      const f = failure(e, { chat, ref });
      log('error', f.body.error.code, { site: name, phase: f.body.error.phase, session, target: chat?.targetId, message: e.message });
      if(e instanceof SiteRefusal) bridge.refused(name, e);
      fail(e instanceof SiteRefusal ? e.kind : f.body.error.code, e.message);
      return json(f.body, f.status, { ...(f.retry ? { 'retry-after': String(Math.ceil(f.retry)) } : {}), ...headers });
    };
    /* what is remembered of the chat after a turn; msg is the assistant message the client got (null: it got none).
       Returns { warning } */
    const record = async (reply, msg) => {
      const patch = { model: pick ? `${name}/${pick}` : name };
      /* the first turn of a new chat has nothing before it */
      if(bound?.fresh) Object.assign(patch, { prev: '', before: '', count: 0 });
      if(bound?.adopted) patch.adopted = true;
      /* found by its title: it needs no rename */
      if(bound?.found) Object.assign(patch, { title: session, renamed: true });
      if(bound) Object.assign(patch, { turn: chat.sent ? turn.prompt : null, reply: msg ? reply : null, given: msg ? line(msg) : null, delivered: !!msg });
      try {
        /* a new chat gets its address a moment after the first prompt */
        if(bound?.fresh && chat.sent) for(let i = 0; i < 33 && !chatRef(ACTIVE[name], (await chat.pageState()).href); i++) await sleep(300);
        const { rec, warning } = await recordChat(ACTIVE[name], name, chat, { session: ctx.session, label: session ?? ctx.label, own: session, noRename: bridge.o.noRename, conv: bound?.conv, patch });
        ref = chatRef(ACTIVE[name], rec?.url) ?? ref;
        if(rec) designator = recordId(rec);
        if(bound && rec) chat.boundUrl = rec.url;
        await bridge.track(chat, name);
        let turns;
        if(rec && !msg && chat.sent) withJournal(convId(rec), j => ({ save: true, value: journal.typed(j, ownText('user', full)) }));
        if(rec && msg) {
          /* the prompt as the page renders it, for comparing later */
          const shown = ACTIVE[name].user ? ownTurns(await chat.readTurns()).filter(t => t.role == 'user').pop()?.text : null;
          addItems(convId(rec), [...(bound ? turn.sent : plan.sent.filter(m => !plan.fresh || m.role != 'assistant')), msg]);
          turns = withJournal(convId(rec), j => ({ save: true, value: journal.confirm(j, ownText('user', full), reply, chat.resumed, unixNow(), shown) }));
        }
        return { turns, warning: warning ?? (bound && !ref ? 'the site gives this chat no address, it cannot be named again' : undefined) };
      } catch(e) {
        log('error', 'chat_not_recorded', { message: e.message });
        console.log(`chat-bridge: chat not recorded: ${e.message}`);
        return { warning: `the chat was not recorded: ${e.message}` };
      }
    };
    /* the site refused a prompt it shows: watch must still know the bridge typed it, so the chat is recorded */
    const noteTyped = async () => {
      try {
        const { href } = await chat.pageState();
        if(!isChatUrl(ACTIVE[name], href)) return;
        const rec = upsert(sameChat(name, href), { url: href, site: name }, session ? { id: session } : {});
        withJournal(convId(rec), j => ({ save: true, value: journal.typed(j, ownText('user', full)) }));
      } catch(e) {
        log('error', 'prompt_not_noted', { message: e.message });
        console.log(`chat-bridge: prompt not noted: ${e.message}`);
      }
    };
    const chatHeaders = warning => ({
      ...(bound && ref ? { 'x-chat-bridge-chat-id': ref.id, 'x-chat-bridge-chat-url': ref.url } : {}),
      ...(designator ? { 'x-chat-bridge-chat-name': designator.replace(/[^\x20-\x7e]+/g, ' ') } : {}),
      ...(warning ? { 'x-chat-bridge-warning': String(warning).replace(/[^\x20-\x7e]+/g, ' ') } : {}),
    });

    try {
      const named = req.headers.get('x-chat-bridge-chat');
      if(named && !session) {
        bound = resolveChat(named, name);
        ref = chatRef(ACTIVE[name], bound.url);
        if(!bound.fresh) unlock = await bridge.lock(chatKey(name, bound.url ?? bound.ref));
      } else if(session) {
        const own = await bridge.lock(`${name} session ${session}`);
        unlock = own;
        const last = named ? null : loadChats().filter(c => c.site == name && c.id == session && c.url).pop();
        bound = last ? { url: last.url, ref: last.url, conv: convId(last) } : { fresh: true, url: null };
        if(last) {
          ref = chatRef(ACTIVE[name], last.url);
          const chatLock = await bridge.lock(chatKey(name, last.url));
          unlock = () => (chatLock(), own());
        }
      }
      /* the client left while the request waited: nothing is typed */
      if(cancelled) {
        release();
        return json({ error: { message: 'the client closed the request' } }, 499);
      }

      chat = await bridge.acquire(name, messages, pick, bound?.url, session);
      log('route', 'served', { site: via, session, target: chat.targetId });
      chat.sent = false;
      chat.phase = 'find';
      current = chat;

      let resume, expected, rec;
      let url = null;
      /* a session without a record: its chat may be on the site already */
      const lookUp = async () => {
        const found = await chat.findChat(session);
        log('chat', found ? 'found' : 'not_found', { session, url: found });
        if(found) bound = { url: found, ref: found, found: true };
      };
      if(session && bound.fresh && !named) await lookUp();
      if(bound && !bound.fresh)
        try {
          url = await chat.openChat(bound.url, bound.ref, pick);
        } catch(e) {
          /* the chat of a session was deleted on the site: it gets a new one */
          if(!session || e.code != 'chat_not_found') throw e;
          bound = { fresh: true, url: null };
          ref = null;
          await lookUp();
          if(!bound.fresh) url = bound.url;
        }
      if(bound && !bound.fresh) {
        ref = chatRef(ACTIVE[name], url);
        rec = loadChats().find(sameChat(name, url));
        if(rec) bound.conv = convId(rec);
        else if(!bound.found) bound.adopted = true;
        turn = newTurn(messages, format);
        ({ expected } = turn);
        if(!turn.sent.length) throw new BridgeError('invalid_chat', 'no message after the last assistant one', { phase: 'send' });
        /* the same turn again, its reply never reached the client: read it, do not type */
        const prev = expected ? line(expected) : '';
        if(rec?.turn === turn.prompt && rec.prev === prev && !(rec.delivered && rec.given === prev)) {
          await settledTurns(chat, () => true, 5000);
          resume = { count: rec.count, text: rec.before };
        } else if(session) {
          /* an aborted turn may still be answered: type after the site has finished, whatever it shows */
          await settledTurns(chat, () => true);
          for(const end = Date.now() + (over.timeout ?? ACTIVE[name].timeout ?? bridge.o.timeout) * 1000; Date.now() < end && (await chat.readReply()).busy; ) await sleep(400);
        } else {
          chat.phase = 'verify';
          await verifyChat(chat, expected, rec, tools);
        }
        plan = { prompt: turn.prompt, fresh: false, sent: turn.sent };
      } else {
        plan = planPrompt(messages, bound ? { held: () => -1 } : chat, pick, format);
        if(bound) turn = { prompt: plan.prompt, sent: plan.sent, expected: null };
      }

      fresh = plan.fresh;
      const send = !resume && attachmentParts(plan.sent).length ? files.slice(files.length - attachmentParts(plan.sent).length) : [];
      if(send.length && !force && !ACTIVE[name]?.capabilities?.vision) throw new BridgeError('attachments_not_supported', `${name} is not marked as taking attachments (capabilities.vision), the request has images, audio or files`);
      if(plan.fresh) await chat.newChat(pick);
      const blocks = !!ACTIVE[name]?.fileBlocks;
      const body = tools ? plan.prompt + TOOL_REMINDER(format, blocks ? tools : null) : plan.prompt;
      full = plan.fresh && tools ? `${toolPreamble(tools, format, blocks)}\n\n${body}` : body;
      const max = ACTIVE[name]?.maxPrompt;
      if(!resume && ctx.attempts.length && full.length > bridge.o.maxReplay) {
        const e = new BridgeError('context_length_exceeded', `the conversation is ${full.length} characters, more than the ${bridge.o.maxReplay} the bridge replays on another site after a failure (--max-replay)`);
        const res = failed(e);
        fail('replay_too_long');
        release();
        return res;
      }
      if(!resume && max && full.length > max) {
        const res = failed(new BridgeError('context_length_exceeded', `${name} takes at most ${max} characters per message, this prompt has ${full.length}`));
        fail('too_long');
        release();
        return res;
      }

      /* saved before Enter, so a bridge that dies now does not type the turn twice */
      const onSend = bound && !bound.fresh && rec ? before => {
        upsert(sameChat(name, rec.url), { turn: turn.prompt, prev: expected ? line(expected) : '', before: before.text, count: before.count, reply: null, given: null, delivered: false });
        withJournal(convId(rec), j => ({ save: true, value: journal.typed(j, ownText('user', full)) }));
      } : undefined;
      /* turns made since the last look are listed before this one */
      if(!resume && !plan.fresh)
        try {
          const { href } = await chat.pageState();
          const known = loadChats().find(sameChat(name, href));
          if(known && withJournal(convId(known), j => ({ value: j.turns.length }))) await syncPage(chat, convId(known), ownTurns(await chat.readTurns()));
        } catch(e) {
          log('error', 'watch_journal_not_brought_up_to_date', { message: e.message });
          console.log(`chat-bridge: watch journal not brought up to date: ${e.message}`);
        }
      gen = chat.ask(full, { ...over, files: send, resume, onSend, strict: !!bound && !session });
    } catch(e) {
      /* typed text in the box is no failure of the site */
      if(e.code != 'input_busy') bridge.stats.record(name, { ok: false, ms: Date.now() - t0, promptChars: full?.length, kind: e.kind ?? 'error', message: e.message });
      const res = failed(e);
      release();
      return res;
    }

    /* the counters of the site: one record per request that reached it */
    const done = (ok, reply = '', e) => e?.code != 'input_busy' && bridge.stats.record(name, { ok, ms: Date.now() - t0, promptChars: full.length, replyChars: reply.length, kind: e?.kind ?? 'error', message: e?.message });

    const id = `chatcmpl-${Date.now().toString(36)}`,
      created = Math.floor(Date.now() / 1000);
    /* what the harness reads of every answer: the site that served it, the id, the time; tokens are estimated (chars / 4) */
    const hdr = () => {
      const b = bridge.budget(name);
      const w = bridge.stats.data.sites[name]?.learned?.windowSec;
      return {
        'x-routed-via': via,
        'x-request-id': id,
        'x-response-ms': String(Date.now() - t0),
        'x-chat-bridge-context': fresh ? 'replayed' : 'continued', /* the chat held the start of the conversation, or the whole of it was typed into a new one */
        ...(ctx.attempts.length ? { 'x-fallback-attempts': String(ctx.attempts.length), 'x-fallback-trail': ctx.attempts.map(a => `${a.site}/default key1: ${a.kind}`).join('; ') } : {}),
        /* the learned budget; the reset is an estimate (the window as the last notice named it, else a day from now) */
        ...(b ? { 'x-ratelimit-limit': String(b.limit), 'x-ratelimit-remaining': String(b.remaining), 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + (w ?? 86400)) } : {}),
      };
    };
    const usageOf = reply => {
      const prompt = Math.ceil(full.length / 4);
      const completion = Math.ceil(reply.length / 4);
      return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, estimated: true };
    };
    const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    const remember = msg => {
      if(!bound) chat.history = [...messages, msg];
    };
    /* the client went away: a named chat is left to finish, the reply is read on the next request */
    const abandon = () => (bound ? Promise.resolve() : chat.abandon());

    /* the reply text -> an assistant message, with tool_calls if it has any */
    const toMessage = text => {
      const calls = tools ? extractCalls(text, tools) : [];
      if(!calls.length) return { role: 'assistant', content: text };
      return { role: 'assistant', content: null, tool_calls: calls.map((c, i) => ({ id: `call_${id}_${i}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } })) };
    };

    if(!stream) {
      let text = '';
      try {
        for await (const t of gen) text = t;
      } catch(e) {
        if(e.code != 'input_busy') chat.history = [];
        done(false, '', e);
        const sent = chat.sent;
        if(bound) refusedTurn(chat, e, ref?.url);
        if(chat.sent) await record(text, null);
        else if(sent) await noteTyped();
        const res = failed(e, hdr());
        release();
        return res;
      }
      if(cancelled) {
        if(bound) await record(text, null);
        await abandon();
        release();
        return json({ error: { message: 'the client closed the request' } }, 499);
      }
      done(true, text);
      let msg = toMessage(text);
      let finish = msg.tool_calls ? 'tool_calls' : 'stop';
      remember(msg);
      /* max_tokens and stop cut a text answer, never a tool call; the chat then holds more than the client got */
      if(!msg.tool_calls) {
        const v = limit(text);
        if(v.finish) {
          msg = { role: 'assistant', content: v.text };
          finish = v.finish;
          chat.history = [];
        }
      }
      const { warning, turns } = await record(text, msg);
      const res = json({ id, object: 'chat.completion', created, model, choices: [{ index: 0, message: msg, finish_reason: finish }], usage: usageOf(text), ...(bound ? { chat_bridge: { chat: ref, turns } } : {}) }, 200, { ...hdr(), ...chatHeaders(warning) });
      release();
      return res;
    }

    /* wait for the first reply text, so a refusal can still be a real
       HTTP status instead of an error event in the middle of a stream */
    let first;
    try {
      first = await gen.next();
    } catch(e) {
      if(e.code != 'input_busy') chat.history = [];
      done(false, '', e);
      const sent = chat.sent;
      if(bound) refusedTurn(chat, e, ref?.url);
      if(chat.sent) await record('', null);
      else if(sent) await noteTyped();
      const res = failed(e, hdr());
      release();
      return res;
    }
    if(cancelled) {
      if(bound) await record('', null);
      await abandon();
      release();
      return json({ error: { message: 'the client closed the request' } }, 499);
    }
    if(bound) ref = chatRef(ACTIVE[name], (await chat.pageState()).href) ?? ref;
    /* leaving this generator early (a cut, a cancel) must finish gen too, or the tab's queue never frees */
    const replies = (async function* () {
      try {
        if(!first.done) yield first.value;
        yield* gen;
      } finally {
        await gen.return();
      }
    })();

    /* strings, not bytes: serve() drops Uint8Array chunks (see BUGS).
       Text streams as it grows; with tools only up to what could be the start of a tool call (holdIndex), and the
       calls follow as tool_calls once the reply is whole */
    return new Response(
      new ReadableStream({
        async start(c) {
          let sent = '', text = '', cut = null;
          const emit = x => {
            logChunk(req.logId, x);
            try {
              c.enqueue(x);
            } catch(e) {
              cancel(); /* the stream is gone */
            }
          };
          try {
            emit(chunk({ role: 'assistant', content: '' }));
            for await (const t of replies) {
              text = t;
              if(cancelled) break;
              const v = view(t, false);
              /* only append-only growth is streamable, a rewrite waits */
              if(v.text.length > sent.length && v.text.startsWith(sent)) {
                emit(chunk({ content: v.text.slice(sent.length) }));
                sent = v.text;
              }
              /* a cut that no tool call can still follow: stop the site, it would go on generating */
              if(v.finish && !tools) {
                cut = v.finish;
                break;
              }
            }
            if(cancelled) {
              if(bound) await record(text, null);
              await abandon();
              release();
              try {
                c.close();
              } catch(e) {}
              return;
            }
            done(true, text);
            let finish = cut,
              given;
            if(!cut) {
              const msg = toMessage(text);
              if(msg.tool_calls) {
                emit(chunk({ tool_calls: msg.tool_calls.map((t, index) => ({ index, ...t })) }));
                finish = 'tool_calls';
                given = msg;
                remember(msg);
              } else {
                const v = view(text, true);
                if(v.text.length > sent.length && v.text.startsWith(sent)) emit(chunk({ content: v.text.slice(sent.length) }));
                finish = v.finish ?? 'stop';
                sent = v.text;
                given = { role: 'assistant', content: v.text };
                remember({ role: 'assistant', content: text });
                if(v.finish) chat.history = [];
              }
            } else {
              given = { role: 'assistant', content: sent };
              await abandon();
            }
            const { warning, turns } = await record(text, given);
            const named = bound || warning ? { chat_bridge: { ...(bound ? { chat: ref, turns } : {}), ...(warning ? { warning } : {}) } } : {};
            emit(chunk({}, finish) + `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: usageOf(sent || text), ...named })}\n\n` + 'data: [DONE]\n\n');
          } catch(e) {
            if(e.code != 'input_busy') chat.history = [];
            done(false, sent, e);
            if(e instanceof SiteRefusal) bridge.refused(name, e);
            const typed = chat.sent;
            if(bound) refusedTurn(chat, e, ref?.url);
            if(chat.sent) await record(text, null);
            else if(typed) await noteTyped();
            emit(`data: ${JSON.stringify(failure(e, { chat, ref }).body)}\n\n`);
          }
          release();
          try {
            c.close();
          } catch(e) {}
        },
        cancel,
      }),
      { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...hdr(), ...chatHeaders() } },
    );
    };

    const session = req.headers.get('x-session-id') ?? req.headers.get('x-chat-bridge-conversation');
    const auto = /^auto(?::(smart|fast|reliable|cheap|balanced))?$/.exec(model);
    if(auto && req.headers.get('x-chat-bridge-chat')) {
      const f = failure(new BridgeError('invalid_chat', `a named chat needs a site as model, not "${model}"`));
      return json(f.body, f.status);
    }
    if(!auto) {
      const r = resolveModel(model);
      if(r.error) return json({ error: { message: r.error.message, type: 'invalid_request_error', code: r.error.code, param: 'model' } }, r.error.status);
      return attempt(r.site, { attempts: [], session, label: req.headers.get('x-session-name') }, r.pick);
    }

    /* auto: the best ready site, the next one when it refuses before any reply text (the conversation is replayed
       there as one transcript); a streamed answer that already began cannot move */
    const ctx = { attempts: [], session, label: req.headers.get('x-session-name') };

    for(const name of bridge.route(auto[1] ?? 'balanced', { tools: !!tools, session, vision: !!files.length })) {
      ctx.failed = null;
      const res = await attempt(name, ctx);
      if(ctx.failed?.kind == 'no_browser' || ctx.failed?.kind == 'browser_unreachable' || ctx.failed?.kind == 'input_busy') return res;
      if(!ctx.failed) {
        if(session) bridge.sticky.set(session, name);
        return res;
      }
      ctx.attempts.push({ site: name, ...ctx.failed });
    }

    /* nothing answered: the gateway's wording, so a client that reads its errors (the harness skip) understands it */
    const trail = ctx.attempts.map(a => `${a.site}/default key1: ${a.kind}`).join('; ');
    const soonest = Math.min(...[...bridge.cooldown.values()].map(c => c.until).filter(u => u > now()));
    const retry = Number.isFinite(soonest) ? Math.ceil((soonest - now()) / 1000) : null;
    const limited = !ctx.attempts.length || ctx.attempts.every(a => ['rate_limit', 'login', 'billing'].includes(a.kind));
    const message = ctx.attempts.length
      ? `All models ${limited ? 'rate-limited' : 'failed'} after ${ctx.attempts.length} attempt${ctx.attempts.length == 1 ? '' : 's'}.${retry ? ` Soonest cooldown reset ~${retry}s.` : ''} Attempt trail: ${trail}. Last error: ${ctx.attempts.at(-1).message ?? ctx.attempts.at(-1).kind}`
      : `All models exhausted: no site can serve this request right now${tools ? ' (tool-capable sites only)' : ''}.${retry ? ` Soonest cooldown reset ~${retry}s.` : ''}`;
    return json({ error: { message, type: limited ? 'rate_limit_error' : 'api_error', code: limited ? 'routing_exhausted' : 'upstream_failed', param: null } }, limited ? 429 : 502, {
      ...(retry && limited ? { 'retry-after': String(retry) } : {}),
      'x-fallback-attempts': String(ctx.attempts.length),
      ...(trail ? { 'x-fallback-trail': trail } : {}),
    });
  };
}

const HELP = `chat-bridge - drive a chatbot web page in a real browser over CDP, from the command line or as an OpenAI-compatible HTTP endpoint.

Usage: qjsm chat-bridge.js [options] COMMAND [arg]

Commands:
  serve                    OpenAI-style server on 127.0.0.1 (--listen), run until killed. If one already serves
                           the port: an older one is restarted, else nothing is done
  send "prompt"            type the prompt into the chat, print the reply
  read                     print the latest reply of the chat
  eval "expr"              raw Runtime.evaluate on the chat page
                           (these three need --id or --url; a running serve does them)
  status                   state of the running serve, as JSON
  restart                  the running serve starts again (same PID and port) once the replies in flight are done
  list                     list the browser's tabs: site, url, title
  check [site ...]        ask the running bridge (/v1/check) to probe a site with a real prompt and
                          print stage, timing and result; default: every site that can be asked now
  chats | chats forget [site]
                           list the chats the bridge created (or forget the records; the sites'
                           own history is untouched)
  help                     this text

Options:
  --id NAME          send/read/eval: the chat by name: cb-xxxxxx, conv_ id, chat id, title or session
                    (with --site, also a chat the bridge has no record of)
  --url URL          send/read/eval: the chat by its address
  --site NAME        send/read/eval: the site of --id; serve routes by model name
                    (deepseek|gemini|qwen|kimi|chatgpt|duck|deepai|openrouter|mistral)
  --profile DIR      the bridge's own browser profile (default ~/.chat-bridge-profile, or CHAT_BRIDGE_PROFILE)
  --port N           the browser's CDP port, if it has to be started (default 9222, or the next free one)
  --host H           CDP host (default 127.0.0.1); a browser on another host cannot be started from here, so it implies --attach
  --attach           use the browser on --host:--port as it is, instead of starting the bridge's own one
  --clock FILE       tests: read the time for cooldowns from FILE (unix seconds)
  --listen N         serve: listen port (default 8089, 0 = any free port); send/read/eval: the running
                    bridge (default: that of the last serve)
  --max N            serve: chat tabs per site (default 3)
  --idle SEC         a reply unchanged this long = done (default 2.5)
  --timeout SEC      give up waiting for a reply after this long (default 180)
  --max-replay N     how many characters of history to replay on another site after a failure (default 60000)
  --allow-paid       serve: also route to pay-as-you-go sites such as openrouter, refused by default
                    (or CHAT_BRIDGE_ALLOW_PAID=1)
  --new-tabs         serve: always create tabs with Target.createTarget; by default an already
                    open blank tab is navigated instead, because some browsers open a new window
                    for a created target
  --no-rename        serve: don't rename the tabs after the first reply
  -j, --ndjson       read: one {"role":...,"content":...} object per line
  --verbose          send/read/eval: say on stderr whether a running bridge or CDP is used.
                    Log bodies uncut; serve without --log then logs to stderr instead of its
                    default file: doc/LOGGING.md
  --log FILE         append the log lines to FILE (default: serve ~/.cache/chat-bridge/bridge.log,
                    every other command stderr)

Environment:
  CHAT_BRIDGE_PROFILE      same as --profile
  CHAT_BRIDGE_ALLOW_PAID   same as --allow-paid, when set to 1
`;

function parseArgs(argv) {
  const o = { maxReplay: 60000, port: 9222, host: '127.0.0.1', listen: 8089, max: 3, idle: 2.5, timeout: 180, site: null, id: null, url: null, allowPaid: getenv('CHAT_BRIDGE_ALLOW_PAID') == '1', newTabs: false, ndjson: false, clock: null, attach: false, profile: getenv('CHAT_BRIDGE_PROFILE') || `${getenv('HOME')}/.chat-bridge-profile`, rest: [], given: new Set() };
  const num = new Set(['port', 'listen', 'max', 'idle', 'timeout', 'maxReplay']);
  for(let i = 0; i < argv.length; i++) {
    if(argv[i] == '--help' || argv[i] == '-h') {
      o.help = true;
      continue;
    }
    if(argv[i] == '--allow-paid') {
      o.allowPaid = true;
      continue;
    }
    if(argv[i] == '--attach') {
      o.attach = true;
      continue;
    }
    if(argv[i] == '--new-tabs') {
      o.newTabs = true;
      continue;
    }
    if(argv[i] == '--no-rename') {
      o.noRename = true;
      continue;
    }
    if(argv[i] == '--ndjson' || argv[i] == '-j') {
      o.ndjson = true;
      continue;
    }
    if(argv[i] == '--verbose') {
      o.verbose = true;
      continue;
    }
    if(argv[i] == '--log') {
      o.log = argv[++i];
      continue;
    }
    const m = /^--(\w+)$/.exec(argv[i].replace(/^--max-replay$/, '--maxReplay'));
    if(m && m[1] in o && m[1] != 'rest' && m[1] != 'given') {
      o.given.add(m[1]);
      o[m[1]] = num.has(m[1]) ? +argv[++i] : argv[++i];
    }
    else o.rest.push(argv[i]);
  }
  /* a browser on another host cannot be started from here */
  if(!['127.0.0.1', 'localhost', '[::1]'].includes(o.host)) o.attach = true;
  return o;
}

async function main() {
  const o = parseArgs(scriptArgs.slice(1));
  const [cmd, arg] = o.rest;
  if(o.help) { console.log(HELP); return; }
  if(!cmd) throw new Error('usage: qjsm chat-bridge.js [options] serve|status|restart|send|read|eval|list|check|chats|help [arg]');

  clockFile = o.clock;
  /* serve picks its own destination below */
  if(cmd != 'serve') setLog({ verbose: o.verbose, file: o.log ?? null, stderr: true });
  const bridge = new Bridge(o);

  if(cmd == 'chats') {
    /* chats the bridge created: `chats` lists them, `chats forget [site]`
       drops the records (the sites' own history is untouched) */
    const list = loadChats();
    if(arg == 'forget') {
      const keep = list.filter(c => o.rest[2] && c.site != o.rest[2]);
      saveChats(keep);
      for(const c of list) if(!keep.includes(c)) remove(itemsFile(convId(c)));
      console.log(`forgot ${list.length - keep.length} of ${list.length} records`);
      return;
    }
    const per = {};
    for(const c of list) {
      per[c.site] = (per[c.site] ?? 0) + 1;
      console.log(`${c.site}\t${c.created}\t${recordId(c)}\t${c.renamed ? c.title : c.why ? `(not renamed: ${c.why})` : '-'}\t${c.url}`);
    }
    console.log(Object.entries(per).map(([k, v]) => `${k}: ${v}`).join(', ') || 'no chats recorded');
    return;
  }

  if(cmd == 'list') {
    for(const t of await bridge.tabs()) console.log(`${bridge.siteOf(t)?.[0] ?? '-'}\t${t.url}\t${t.title}`);
    return;
  }

  if(cmd == 'help') { console.log(HELP); return; }

  if(cmd == 'tabs') {
    for(const t of tabTable(loadTabs(TABS_DIR))) console.log(`${t.site}\t${t.session ?? '-'}\t${t.url ?? '-'}\t${t.target}\tpid ${t.pid}${t.alive ? '' : ' (gone)'}`);
    return;
  }

  if(cmd == 'check') {
    /* asks the running bridge (tabs it holds are busy for it, and its stats are the ones that count) */
    const r = await fetch(`http://127.0.0.1:${o.listen}/v1/check`, { method: 'POST', body: JSON.stringify(o.rest.length > 1 ? { site: o.rest.slice(1) } : {}) }).catch(() => null);
    if(!r) throw new Error(`no chat-bridge serving on port ${o.listen} (--listen); start one with: serve`);
    const { results } = await r.json();
    for(const x of results) console.log(`${x.ok ? 'ok  ' : 'FAIL'}  ${x.site.padEnd(12)} ${x.stage.padEnd(6)} ${String(x.ms).padStart(6)} ms  ${x.skipped ? `skipped (${x.skipped})` : (x.error ?? x.reply ?? '')}`);
    exit(results.every(x => x.ok) ? 0 : 1);
  }

  if(cmd == 'serve') {
    /* one bridge per port: an older one is told to load the current code */
    const other = o.listen ? await running(o.listen) : null;
    if(other) {
      if(other.old) throw new Error(`an older chat-bridge without /v1/version serves port ${o.listen}, stop it and start it again`);
      const since = t => new Date(t).toISOString();
      if(other.build >= BUILD) return console.log(`chat-bridge: already running on port ${o.listen} (pid ${other.pid}, built ${since(other.build)})`);
      if(!(await call(o.listen, '/restart', {}))?.ok) throw new Error(`the chat-bridge on port ${o.listen} (pid ${other.pid}) did not take the restart, stop it and start it again`);
      return console.log(`chat-bridge: port ${o.listen} has an older one (pid ${other.pid}, built ${since(other.build)}, this is ${since(BUILD)}): it restarts`);
    }
    /* the logger goes on first: a wrong --log FILE must fail here, before anything else */
    const logFile = o.log ?? (o.verbose ? null : `${CHATS_DIR}/bridge.log`);
    try {
      if(logFile && !o.log) for(const d of [`${getenv('HOME') ?? '.'}/.cache`, CHATS_DIR]) mkdir(d, 0o700);
      setLog({ verbose: o.verbose, file: logFile });
    } catch(e) {
      /* the default log is not worth failing the start, a named one is */
      if(o.log) throw e;
      console.log(`chat-bridge: no log: ${e.message}`);
    }
    const handle = completions(bridge);
    const started = new Date().toISOString();
    let restarting = false,
      pending = 0;

    /* a browser to attach to: fail now, with the fix, rather than on the first request. An own one is started
       when it is first needed */
    try {
      if(o.attach) await fetch(bridge.url('/json/version'));
    } catch(e) {
      throw new Error(`no browser on CDP ${o.host}:${o.port}, start one with: google-chrome --remote-debugging-port=${o.port} --user-data-dir=$HOME/.chat-bridge-profile`);
    }
    /* an own browser that is not started yet has no version to report */
    log('tab', 'start', { version: (await bridge.browserJson('/json/version').catch(() => null))?.Browser, port: o.port, profile: o.attach ? undefined : o.profile });

    let server;
    /* finishes the replies in flight and replaces the process */
    const again = async () => {
      if(restarting) return;
      restarting = true;
      console.log('chat-bridge: restarting once the replies in flight are done');
      log('tab', 'restart', { pid: ownPid() });
      try {
        while(pending || bridge.busy()) await sleep(200);
        await sleep(500); /* lws sends the end of a reply on a later turn */
        await bridge.handOver();
        await server.stop(true);
        restart(server.port);
      } catch(e) {
        console.log(`chat-bridge: restart failed: ${e.message}`);
        exit(1);
      }
    };
    /* no handler: ignored, so that a stray one does not end the process */
    signal(SIGUSR1, undefined);
    /* loopback only: this endpoint types into logged-in sessions */
    try {
      server = serve({
        hostname: '127.0.0.1',
        port: o.listen,
        fetch: httpLogged(async req => {
          const url = new URL(req.url);
          const path = url.pathname.replace(/^\/v1/, '');
          if(path == '/models') return json({ object: 'list', data: bridge.models() });
          if(path == '/chats') return listChats(bridge, url.searchParams.get('model'));
          if(path == '/conversations' || path.startsWith('/conversations/')) return conversations(bridge, req, url);
          if(path == '/usage') return json(bridge.usage());
          if(path == '/providers') return json(bridge.providers());
          if(path == '/quota-forecast') return json(bridge.forecast());
          if(path == '/tabs') return json({ object: 'list', data: tabTable(loadTabs(TABS_DIR)) });
          if(path == '/health') return json({ status: 'ok', source: 'chat-bridge', ready: bridge.providers().providers.filter(p => p.status == 'healthy').length, browser: bridge.browserStatus() });
          if(path == '/chat/completions' && req.method == 'POST') {
            if(restarting) return new Response(JSON.stringify({ error: { message: 'chat-bridge is restarting', type: 'api_error', code: 'restarting', retry_after: 2 } }), { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '2' } });
            pending++;
            try {
              return await handle(req);
            } finally {
              pending--;
            }
          }
          if(path == '/version') return json({ source: 'chat-bridge', build: BUILD, pid: ownPid(), browser: { host: o.host, port: o.port, profile: o.profile, ...bridge.browserStatus() } });
          if(path == '/status') return json({ source: 'chat-bridge', pid: ownPid(), port: server.port, build: BUILD, started, restarting, pending, ready: bridge.providers().providers.filter(p => p.status == 'healthy').length, browser: bridge.browserStatus() });
          if((path == '/restart' || path == '/command') && req.method == 'POST') {
            /* a web page cannot send this header without a preflight, which gets a 404 */
            if(!req.headers.get('x-chat-bridge-cli') || req.headers.get('origin')) return json({ error: { message: 'forbidden' } }, 403);
            const body = await req.json();
            if(path == '/restart') {
              setTimeout(again, 100); /* the answer goes out first */
              return json({ source: 'chat-bridge', ok: true, pid: ownPid(), build: BUILD });
            }
            if(restarting) return json({ error: { message: 'chat-bridge is restarting' } }, 503);
            pending++;
            try {
              return json({ text: await command(bridge, body) });
            } catch(e) {
              return json({ error: { message: e.message } }, 400);
            } finally {
              pending--;
            }
          }
          if(path == '/check' && req.method == 'POST') {
            /* body { site: name | [names] }, default every site that can be asked now (one real prompt each) */
            const want = [].concat((await req.json().catch(() => ({}))).site ?? Object.keys(ACTIVE));
            const results = [];
            for(const name of want) results.push(await bridge.check(name));
            return json({ object: 'check', source: 'chat-bridge', results });
          }
          return json({ error: { message: 'not found' } }, 404);
        }),
      });
    } catch(e) {
      throw new Error(e.code == 'EADDRINUSE' ? `${e.message} (another chat-bridge running? pick another port with --listen)` : e.message);
    }

    for(const sig of [SIGINT, SIGTERM])
      signal(sig, () => bridge.closeAll().finally(() => exit(0)));
    mkdir(`${getenv('HOME') ?? '.'}/.cache`, 0o755);
    mkdir(CHATS_DIR, 0o755);
    saveServe(SERVE_FILE, server.port, ownPid());
    /* --listen 0 = any free port; this line is how a parent finds it */
    console.log(`chat-bridge: http://127.0.0.1:${server.port}/v1 (${o.attach ? `browser CDP ${o.host}:${o.port}` : `own browser, profile ${o.profile}`})`);
    return new Promise(() => {}); /* run until killed */
  }

  if(!['send', 'read', 'eval', 'status', 'restart'].includes(cmd)) throw new Error(`unknown command ${cmd}`);
  const port = o.given.has('listen') ? o.listen : (savedPort(SERVE_FILE) ?? o.listen);
  if(cmd == 'status' || cmd == 'restart') {
    const answer = await call(port, `/${cmd}`, cmd == 'restart' ? {} : null);
    if(answer?.source != 'chat-bridge') {
      const v = await running(port);
      if(!v) throw new Error(`no chat-bridge serves port ${port} (--listen)`);
      throw new Error(`the chat-bridge on port ${port}${v.pid ? ` (pid ${v.pid})` : ''} runs older code without /v1/${cmd}, stop it and start it again`);
    }
    return console.log(JSON.stringify(answer, null, 2));
  }
  if(cmd == 'send' && !arg) throw new Error('send needs a prompt');
  if(cmd == 'read' && o.rest.length > 2) throw new Error(`read takes one argument, N or A-B, not ${o.rest.slice(1).join(' ')}`);
  const request = { cmd, arg, id: o.id, url: o.url, site: o.site, ...(o.ndjson ? { ndjson: true } : {}), ...(o.given.has('idle') ? { idle: o.idle } : {}), ...(o.given.has('timeout') ? { timeout: o.timeout } : {}) };
  const server = await running(port);
  /* --verbose: which way the command goes */
  const tell = text => o.verbose && (err.puts(`chat-bridge: ${text}\n`), err.flush());
  /* an older bridge would drop the N of read and print one message */
  const stale = cmd == 'read' && (arg !== undefined || o.ndjson) && server?.build < BUILD;
  if(!server || server.old || stale || !sameBrowser(o, server)) {
    const why = !server ? `no bridge serves port ${port}` : server.old ? `the bridge on port ${port} is too old to take commands` : stale ? `the bridge on port ${port} is too old for this read (chat-bridge restart)` : `the bridge on port ${port} drives another browser`;
    tell(`${why}, using CDP (${o.attach ? `${o.host}:${o.port}` : `own browser, profile ${o.profile}`})`);
    return console.log(await command(bridge, request));
  }
  tell(`running bridge found on port ${port} (pid ${server.pid}), it does the ${cmd}`);

  /* opening the chat and the reply can both take the whole timeout */
  const answer = await call(port, '/command', request, (o.timeout * 2 + 60) * 1000);
  if(!answer) throw new Error(`the chat-bridge on port ${port} did not answer`);
  if(answer.error) throw new Error(answer.error.message);
  console.log(answer.text);
}

/* what `read` is given, "N" (the last N messages) or "A-B", both counted back from the newest one, which is 1: the
   [skip, depth] of the messages from the newest, the single "1" being [0, 1] */
function readRange(arg) {
  const m = /^([1-9]\d*)(?:-([1-9]\d*))?$/.exec(arg);
  if(!m) throw new Error(`read takes N or A-B, counted back from the newest message (1), not ${arg}`);
  const a = +m[1],
    b = m[2] ? +m[2] : 1;
  return [Math.min(a, b) - 1, Math.max(a, b)];
}

/* the messages of the chat from `depth` back up to the newest `skip`, prompts and replies, oldest first */
async function messages(chat, [skip, depth]) {
  const shown = await settledTurns(chat, t => t.length > 0);
  const turns = await olderTurns(chat, shown, list => list.length >= depth);

  return turns
    .slice(Math.max(0, turns.length - depth), Math.max(0, turns.length - skip))
    .map(t => ({ role: t.role, content: ownText(t.role, t.content) }));
}

/* send, read or eval on the chat named by --id or --url: the text to print */
async function command(bridge, { cmd, arg, id, url, site, idle, timeout, ndjson }) {
  if(!['send', 'read', 'eval'].includes(cmd)) throw new Error(`unknown command ${cmd}`);
  const range = cmd == 'read' && arg !== undefined ? readRange(arg) : null;
  const t = chatTarget({ id, url, site });
  /* not while a request of the server types into the same chat */
  const unlock = await bridge.lock(chatKey(t.name, t.url ?? t.ref));
  let chat;
  try {
    chat = await bridge.target({ id, url, site });
    chat.opts = { ...chat.opts, ...(idle ? { idle } : {}), ...(timeout ? { timeout } : {}) };
    if(cmd == 'eval') return JSON.stringify(await chat.cdp.eval(arg), null, 2);
    if(cmd == 'read') {
      /* plain read is the latest reply, as the page has it now */
      const list = range && range.join() != '0,1' ? await messages(chat, range) : null;
      if(ndjson) return (list ?? [{ role: 'assistant', content: (await chat.readReply()).text }]).map(m => JSON.stringify(m)).join('\n');
      return list ? list.map(m => `${m.role}: ${m.content}`).join('\n\n') : (await chat.readReply()).text;
    }
    let text = '';
    for await (const x of chat.ask(arg)) text = x;
    return text;
  } finally {
    chat?.cdp.close();
    unlock();
  }
}

main().then(
  () => exit(0),
  e => {
    console.log('chat-bridge:', e.message);
    exit(1);
  },
);
