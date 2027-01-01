/**
 * chat: drives one chatbot browser tab over CDP (navigation, prompts, replies,
 * sidebar rename, attachments, and refusal detection).
 */
import { URL } from '../../lib/lws/url.js';
import { PAGE_TEXT } from './tool-calls.js';
import { heldPrefix } from './history.js';
import { chatId, idIn, inAccount } from './chat-name.js';
import { parseResetAt } from './image-quota.js';
import { log } from './log.js';
import { BridgeError, SiteRefusal, inputBusy, unreachable } from './errors.js';
import { takeDraft, putBack } from './draft.js';
import { CHALLENGE, SUSPENDED, notice, switched } from './limits.js';
import { setTimeout } from 'os';

/* a path the site would only send a tab to for a purchase */
const PAY_RE = /\/(checkout|billing|pricing|subscribe|subscription|upgrade|payment|purchase|plans?)(\/|$|\?)/i;

/* new page text that says the quota is used up (de/en) */
const LIMIT_RE = /(message|nachrichten|usage|request|anfrage|daily|tages|free)[\s-]*(limit|quota|kontingent)|limit[\s\w]{0,20}(reached|erreicht|exceeded|überschritten)|(reached|erreicht|exceeded)[\s\w]{0,30}limit|too many (requests|messages|people)|zu viele (anfragen|nachrichten)|rate[\s-]?limit|quota (exceeded|exhausted)|out of (free )?(messages|credits)/i;
export const LOGIN_RE = /\/(log[-_]?in|sign[-_]?in|sign[-_]?up|auth|authenticate|authorize)\b/i;

/* "in 3 Stunden", "in 45 minutes", "after 2 days" -> seconds, else undefined */
export function parseReset(text) {
  /* "Resets 3:27 AM", "resets: Dec 31, 4:25 AM": the next time the local clock shows it */
  const at = /resets?\b.{0,40}?\d{1,2}:\d\d(\s*[ap]\.?m)?/i.exec(text);
  if(at) return Math.max(1, parseResetAt(at[0]) - Math.floor(Date.now() / 1000));
  const m = /(\d+)\s*(hours?|stunden?|std|h|minutes?|minuten?|min|days?|tage?n?)\b/i.exec(text);
  if(!m) return undefined;
  const unit = m[2].toLowerCase();
  return +m[1] * (/^(h|std|hour|stund)/.test(unit) ? 3600 : /^(d|tag)/.test(unit) ? 86400 : 60);
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));

/* page-side function: the matches of a selector that are not inside another match (one element per message) */
export const OUTERMOST = `sel => { const n = [...document.querySelectorAll(sel)]; return n.filter(e => !n.some(o => o != e && o.contains(e))); }`;

/* page-side function: the position of a message in a list the site keeps only partly on the page (deepseek),
   null where all of it is there */
export const KEY = `e => { const k = e.closest('[data-virtual-list-item-key]')?.getAttribute('data-virtual-list-item-key'); return k == null || +k < 0 ? null : +k; }`;

/* index of the menu entry meaning `model`, -1 none: the one with that text, else the first containing it
   (glm-5.3 must not take GLM-5.3-Flash). Runs in the page too: no outside names */
export function menuEntry(labels, model) {
  const want = model.toLowerCase();
  const names = labels.map(l => l.trim().toLowerCase());
  const exact = names.indexOf(want);
  return exact >= 0 ? exact : names.findIndex(n => n.includes(want));
}

/* false if the user message `shown` cannot be `prompt`. Starts are compared, letters and digits only, as a site
   renders markdown away and folds long messages */
function ownTurn(shown, prompt) {
  const bare = t => t.replace(/[^\p{L}\p{N}]+/gu, ''),
    a = bare(shown),
    b = bare(prompt);
  return a.includes(b.slice(0, 40)) || (a.length >= 20 && b.includes(a.slice(0, 40)));
}

/* one Chat per browser tab: owns the CDP session and serializes asks */
export class Chat {
  history = []; /* messages known to be in the open chat */
  session = null; /* the session this tab belongs to */
  dirty = false; /* anything typed since the page was loaded */
  model = null; /* the model picked on the site (site/model), null = the site's default */
  picked = null; /* the model picked in the page that was loaded last */
  stopped = false; /* set by interrupt(): the running ask() returns at its next poll */
  busy = false;
  takeDrafts = false; /* the request holding the tab sends: a person's text is set aside, not refused */
  draft = null; /* { text, file }: a person's text while it is out of the box, see draft.js */
  sent = false; /* the current prompt reached the page */
  phase = 'send'; /* where the current ask() is */
  boundUrl = null; /* the chat a client named, while the tab holds it */
  #tail = Promise.resolve();
  #change = null; /* the pending #watch() of the page */

  constructor(site, cdp, opts) {
    this.site = site;
    this.cdp = cdp;
    this.opts = opts;
  }

  /* every turn on the page, oldest first: [{ role, content }]. User turns only where the site names them (`user`).
     On a `keeps` site each also has el, a hidden number that stays with its element */
  async readTurns() {
    const { reply, user, drop } = this.site;
    const turns = await this.cdp.eval(`(() => { const text = ${PAGE_TEXT}; const user = ${JSON.stringify(user ?? null)}, drop = ${JSON.stringify(drop ?? null)};
      return (${OUTERMOST})(${JSON.stringify(user ? `${reply}, ${user}` : reply)}).map(e => ({ role: user && e.matches(user) ? 'user' : 'assistant', content: text(e, drop), key: (${KEY})(e), el: ${!!this.site.keeps} ? (e.__cbTurn ??= window.__cbTurns = (window.__cbTurns ?? 0) + 1) : undefined })); })()`);
    /* a message just sent has no key yet: its neighbours' places give its own */
    let prev = null;
    for(const t of turns) prev = t.key ??= prev == null ? null : prev + 1;
    let next = null;
    for(let i = turns.length; i-- > 0; ) next = turns[i].key ??= next == null ? null : next - 1;
    /* not enumerable, so it stays out of what clients get */
    if(this.site.keeps)
      for(const t of turns) {
        const { el } = t;
        delete t.el;
        Object.defineProperty(t, 'el', { value: el });
      }
    return turns;
  }

  readReply() {
    return this.cdp.eval(`(() => { const n = (${OUTERMOST})(${JSON.stringify(this.site.reply)});
      const busy = !!document.querySelector(${JSON.stringify(this.site.busy ?? null)} || null);
      const last = n[n.length - 1]; if(!last) return { count: 0, text: '', busy };
      return { busy, count: (${KEY})(last) ?? n.length, text: (${PAGE_TEXT})(last, ${JSON.stringify(this.site.drop ?? null)}) }; })()`);
  }

  /* scrolls the conversation by `screens` (negative: towards the older turns), without it to the newest turn;
     false if it did not move. `atTop` tells whether the top of what is loaded was reached */
  async scroll(screens = null) {
    const [moved, atTop] = await this.cdp.eval(`(() => { let e = (${OUTERMOST})(${JSON.stringify(this.site.reply)})[0];
      while(e && !(e.scrollHeight > e.clientHeight + 5 && /auto|scroll/.test(getComputedStyle(e).overflowY))) e = e.parentElement;
      if(!e) return [false, true];
      const at = e.scrollTop;
      e.scrollTop = ${screens === null} ? e.scrollHeight : Math.max(0, at + e.clientHeight * ${screens ?? 0});
      return [e.scrollTop != at, e.scrollTop <= 0]; })()`);
    this.atTop = atTop;
    return moved;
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

  /* before loading another page: typed text is set aside by a request that sends, else it throws */
  async keepDraft() {
    if(!(await this.hasDraft())) return;
    if(!this.takeDrafts) throw inputBusy();
    await takeDraft(this);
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
      if(!input && (await this.cdp.eval(CHALLENGE).catch(() => false))) throw new SiteRefusal('verification', `${this.site.host} asks to verify you are human; nothing is clicked, do it in the tab`);
    }
    if(input) return; /* never saw it: try anyway, the site may have renamed the request */
    const why = await this.cdp.eval(SUSPENDED).catch(() => '');
    if(why) throw new SiteRefusal('suspended', `${this.site.host}: ${why}`, 3600);
    throw new BridgeError('page_changed', 'input field not found, selector outdated? (try: eval)');
  }

  /* throws when the tab is on a login page */
  checkLogin(href) {
    if(href && LOGIN_RE.test(new URL(href).pathname)) throw new SiteRefusal('login', `${this.site.host} wants a login (${href})`, 30);
  }

  /* the newest user message and how many there are, null where the site does not name them */
  async lastUser() {
    if(!this.site.user) return null;
    const turns = (await this.readTurns()).filter(t => t.role == 'user');
    return { count: turns.length, text: turns[turns.length - 1]?.content ?? '' };
  }

  /* false if the newest user message is not `prompt`: the site never stored it. Only its start is compared, and only
     letters and digits, as a site renders markdown away and folds long messages */
  async showsTurn(prompt) {
    const last = await this.lastUser(),
      bare = t => t.replace(/[^\p{L}\p{N}]+/gu, '');
    return !last || bare(last.text).includes(bare(prompt).slice(0, 100));
  }

  inputEmpty() {
    return this.cdp.eval(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(this.site.input)})].find(e => e.offsetParent);
      return !e || !(e.value ?? e.innerText).trim(); })()`);
  }

  /* where a chat with this model starts: `pick.url` is a template with {model}, else the home page */
  startUrl(model) {
    return model && this.site.pick?.url ? this.site.pick.url.replace('{model}', encodeURI(model)) : this.home;
  }

  /* the site's home, as the login this tab is on sees it */
  get home() {
    return inAccount(this.site.home, this.account);
  }

  /* a SiteRefusal while the page shows its limit banner, else null */
  async limitNotice() {
    if(!this.site.limitBox) return null;
    const text = await this.cdp
      .eval(`[...document.querySelectorAll(${JSON.stringify(this.site.limitBox)})].filter(e => e.offsetParent).map(e => e.textContent.trim()).join(' ')`)
      .catch(() => '');
    return text && LIMIT_RE.test(text) ? new SiteRefusal('rate_limit', `${this.site.host}: ${text.replace(/\s+/g, ' ')}`, parseReset(text) ?? 900) : null;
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
      await this.cdp.send('Page.navigate', { url: url ?? this.home });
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
      await this.cdp.send('Page.navigate', { url: this.home });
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

  /* open the site's model menu and click the entry menuEntry() chooses. pick.press names a pointer event
     for a menu that does not open on click() */
  async pickUi(model) {
    const { open, option, press } = this.site.pick;
    const openMenu = press
      ? `dispatchEvent(new PointerEvent(${JSON.stringify(press)}, { bubbles: true, button: 0, pointerType: 'mouse' }))`
      : 'click()';
    for(let i = 0; i < 40; i++) {
      /* (again) while no entry shows: the button can come late, and a second click would close the menu */
      await this.cdp.eval(`[...document.querySelectorAll(${JSON.stringify(option)})].some(e => e.offsetParent) || document.querySelector(${JSON.stringify(open)})?.${openMenu}`).catch(() => {});
      await sleep(250);
      const hit = await this.cdp.eval(`(() => { const n = [...document.querySelectorAll(${JSON.stringify(option)})].filter(e => e.offsetParent);
        const e = n[(${menuEntry})(n.map(e => e.innerText), ${JSON.stringify(model)})];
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

  /* abandon an answer the client no longer wants: the site keeps generating until the page is left. A continued
     chat is loaded again and stays the tab's, with its history; else go home */
  async abandon() {
    this.dirty = true;
    if(this.history.length && chatId((await this.pageState()).href))
      try {
        await this.cdp.send('Page.reload');
        await sleep(500);
        await this.waitInput();
        return;
      } catch(e) {}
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
  async rename(title, { again = 5000 } = {}) {
    let r = await this.renameOnce(title);
    /* a site often offers it only a moment after the first reply */
    if(!r.ok && this.site.rename && again) {
      await sleep(again);
      r = await this.renameOnce(title);
    }
    return r;
  }

  async renameOnce(title) {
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

  /* takes out of the prompt box what a failed send put there. text that is not `typed` is a person's */
  async discard(had, typed) {
    if(had !== null) await this.removeCards(had);
    if(typed && (await this.inputText().catch(() => '')) === typed) await this.clearInput();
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
    const limited = await this.limitNotice();
    if(limited) throw limited;
    /* never type into text a person left there: o.inputWait = seconds to wait for them, then it is set aside */
    for(const end = Date.now() + (o.inputWait ?? 0) * 1000; Date.now() < end && (await this.hasDraft()); ) await sleep(500);
    if(await this.hasDraft()) await takeDraft(this);
    this.dirty = true;
    /* what a failed send has to take out again: the upload cards after `had` and the typed text */
    const had = o.files?.length && this.site.attached ? await this.cards() : null;
    let typed = null, before, start, asked;
    try {
      if(o.files?.length) await this.attach(o.files);
      before = await this.readReply();
      asked = await this.lastUser();
      start = await this.pageState();
      /* the text put back shows on the page: it is no notice of the site */
      if(this.draft) start.lines = [...start.lines, ...this.draft.text.split('\n').map(l => l.trim())];
      const seen = new Set(start.lines);
      const startPath = start.href ? new URL(start.href).pathname : '';
      /* looked at and focused in one step, the person may have started typing meanwhile */
      const free = await this.cdp.eval(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(this.site.input)})].find(e => e.offsetParent);
        if((e.value ?? e.innerText).trim()) return false; e.focus(); return true; })()`);
      if(!free) throw inputBusy();
      await this.cdp.send('Input.insertText', { text: prompt });
      /* the page's own handlers run before Enter arrives */
      await sleep(50);
      typed = await this.inputText();
      let left = typed;
      /* Enter, repeated until the input has emptied = the page took it */
      for(let tries = 0; tries < 4; tries++) {
        /* never press Enter anywhere but in the prompt box: with focus on a
           button (an Upgrade dialog, say) it would activate that button */
        const focused = await this.cdp.eval(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(this.site.input)})].find(e => e.offsetParent);
          if(!e) return false; e.focus(); return e === document.activeElement || e.contains(document.activeElement); })()`);
        if(!focused) {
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
        /* 3 s in all, looked at often at first: the reply is read only after this */
        for(let ms = 20, waited = 0; waited < 3000; waited += ms, ms = Math.min(300, ms * 2)) {
          await sleep(ms);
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
    } catch(e) {
      if(!this.sent) await this.discard(had, typed);
      throw e;
    } finally {
      await putBack(this);
    }

    yield* this.#reply(before, start, prompt, o, asked);
  }

  /* resolves at the next change of the page's text or elements. a timer in the page would be throttled in a
     hidden tab, so the caller bounds the wait. one is pending at a time */
  #watch() {
    return (this.#change ??= this.cdp
      .eval(`new Promise(done => { (window.__cbWake ??= []).push(done);
        (window.__cbWatch ??= new MutationObserver(() => window.__cbWake.splice(0).forEach(f => f(true))))
          .observe(document, { childList: true, subtree: true, characterData: true }); })`)
      .catch(() => sleep(400)) /* navigating */
      .finally(() => (this.#change = null)));
  }

  /* the reply that follows `before` = { count, text }, as it grows */
  async *#reply(before, start, prompt, o, asked = null) {
    const seen = new Set(start.lines);
    const startPath = start.href ? new URL(start.href).pathname : '';
    this.phase = 'reply';
    this.complete = false; /* true once the reply ended by itself */
    this.switched = false; /* the site named another model */

    /* the request's override, else the site's own expected latency, else the bridge's option */
    const timeout = o.timeout ?? this.site.timeout ?? this.opts.timeout;
    const idle = o.idle ?? this.site.idle ?? this.opts.idle;
    const deadline = Date.now() + timeout * 1000;
    /* an emptied box is no proof of a send: the message must show up, or the reply begin */
    let echo = asked && Date.now() + (this.site.echoWait ?? 30) * 1000;
    let last = null, changed = Date.now();
    let woke, look = 0; /* the first look does not wait for a change */
    while(Date.now() < deadline) {
      /* the next look as soon as the page changes: at least 60 ms apart, at most 400 ms */
      await sleep(60);
      await Promise.race([woke, sleep(340)]);
      woke = this.#watch(); /* before the read, so no change falls between them */
      if(this.stopped) return log('reply', 'interrupted', { target: this.targetId });
      const cur = await this.readReply();
      if(this.cdp.closed) throw unreachable('the connection dropped');
      /* a reopened page may still be loading its older replies */
      if(!cur.text || (o.resume && cur.count < before.count) || (cur.count <= before.count && cur.text == before.text)) {
        /* the whole page's text, not on every change */
        if(Date.now() >= look) {
          look = Date.now() + 400;
          const why = this.refusal(await this.pageState(), seen, prompt, startPath);
          if(why) {
            if(why.kind == 'not_accepted') this.sent = false;
            throw why;
          }
        }
        if(echo && !cur.busy && Date.now() >= echo) {
          const now = await this.lastUser();
          if(now.count <= asked.count && now.text == asked.text) {
            this.sent = false;
            log('send', 'not_shown', { target: this.targetId });
            throw new SiteRefusal('not_accepted', `${this.site.host} emptied the prompt box but never showed the message`);
          }
          echo = null;
        }
        continue;
      }
      /* the reply to a message a person typed, ours being lost, is not ours */
      if(echo) {
        const now = await this.lastUser();
        if(now.text && now.text != asked.text && !ownTurn(now.text, prompt)) {
          this.sent = false;
          log('send', 'not_shown', { target: this.targetId });
          throw new SiteRefusal('not_accepted', `${this.site.host} shows another message instead of the one typed`);
        }
        echo = null;
      }
      if(cur.text != last) {
        last = cur.text;
        changed = Date.now();
        yield last;
      } else if(last && !cur.busy && Math.min(Date.now(), deadline) - changed >= idle * 1000) /* idle within the timeout */
        return (this.complete = true), (this.switched = switched(start.lines, (await this.pageState()).lines, prompt, last)), log('reply', 'done', { target: this.targetId, chars: last.length, ms: Date.now() - deadline + timeout * 1000 });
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
    /* without blanks: the page collapses those of an echoed line */
    const squash = t => t.replace(/\s+/g, ''),
      sent = squash(prompt);
    const fresh = state.lines.filter(l => !seen.has(l) && !sent.includes(squash(l))).join('\n');
    const { sendFailed } = this.site;
    if(sendFailed && fresh.includes(sendFailed)) return new SiteRefusal('not_accepted', `${this.site.host}: ${fresh.split('\n').find(l => l.includes(sendFailed))}`, 60);
    const n = notice(fresh);
    if(n) return new SiteRefusal(n.kind, `${this.site.host}: ${n.line}`, parseReset(n.line));
    const m = LIMIT_RE.exec(fresh);
    if(!m) return undefined;
    const line = fresh.split('\n').find(l => LIMIT_RE.test(l)) ?? m[0];
    return new SiteRefusal('rate_limit', `${this.site.host}: ${line}`, parseReset(fresh.slice(fresh.indexOf(line))) ?? (/too many people/i.test(line) ? 60 : 900));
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
