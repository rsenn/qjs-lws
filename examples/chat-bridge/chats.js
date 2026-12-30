/**
 * chats: list, create, select, rename, pin and delete the chats of a chatbot site over CDP. See doc/DESIGN.md, "Managing
 * chats". Imports only chat-name.js; takes any CDP session with send(method, params) and eval(expression).
 */
import { chatId, idIn, newId } from './chat-name.js';
import { holdsImages } from './image-store.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));

const ITEM = {
  rename: '^(rename|edit chat name|edit name|edit title|rename chat|umbenennen|name bearbeiten)$',
  delete: '^(delete|delete chat|remove|löschen|chat löschen|entfernen)$',
  confirm: '^(delete|delete chat|confirm|yes|ok|löschen|bestätigen|ja)$',
  pin: '^(pin|pin chat|anheften|oben anheften|fixieren)$',
  unpin: '^(unpin|unpin chat|loslösen|lösen)$',
};

/* the path of a chat URL per site name, lowercase (RegExp source), unverified menus fall back to the generic ITEM patterns */
export const PATHS = {
  deepseek: '/a/chat/s/',
  qwen: '^/c/',
  kimi: '^/chat/',
  gemini: '^(/u/\\d+)?/app/',
  chatgpt: '^/c/',
  mistral: '^/(chat|work)/',
  deepai: '^/chat',
};

/* sidebar entry selector per site name where it is not a plain a[href] (qwen's entries have no href) */
export const ENTRIES = { qwen: '.chat-item-drag-link', mistral: 'a[data-sidebar="menu-button"]', deepai: '.chat-history-item-wrapper' };

/* per site name: the "..." button, for a rename dialog its text field and the button that saves it, and the
   delete confirmation buttons where they are in no dialog element */
export const MENUS = {
  deepai: { more: '.chat-history-dots', confirm: '#confirm-yes-btn' },
  qwen: {
    more: 'button[aria-label="Chat Menu"]',
    field: '.qwen-chat-comp-item-rename-modal textarea:not([aria-hidden=true])',
    save: '.qwen-chat-comp-item-rename-modal .qwen-chat-v2-btn-black',
  },
};

/* page-side: the chat id of an entry without address, from its data-session-id (deepai) or the React data of its
   row (qwen), else null */
const ROW_ID = `(a => { if(a.dataset.sessionId) return a.dataset.sessionId;
  let f = a[Object.keys(a).find(k => k.startsWith('__reactFiber'))];
  for(let i = 0; f && i < 8; f = f.return, i++) if(f.memoizedProps?.chatItem?.id) return String(f.memoizedProps.chatItem.id);
  return null; })`;

export class Chats {
  /**
   * @param {{send: Function, eval: Function}} cdp   CDP session of the tab
   * @param {object} site   site definition (home, input, optional `chats`: { path, entry, more, field, save, item })
   */
  constructor(cdp, site) {
    this.cdp = cdp;
    this.site = site;
    const name = String(site.name ?? '').toLowerCase();
    const c = { ...MENUS[name], ...site.chats };
    this.path = new RegExp(c.path ?? PATHS[name] ?? '/(c|chat|a|app|s)/');
    this.entry = c.entry ?? ENTRIES[name] ?? 'a[href]';
    this.more = c.more ?? 'button, [role=button], [aria-haspopup], [class*=more i], [class*=menu i], [class*=dot i], [class*=action i], [class*=option i]';
    this.field = c.field ?? '';
    this.save = c.save ?? '';
    this.confirm = c.confirm ?? '[role=dialog] button, [role=alertdialog] button, dialog button, [class*=modal] button, [class*=dialog] button';
    this.item = { ...ITEM, ...c.item };
  }

  #eval(js) {
    return this.cdp.eval(js).catch(() => null);
  }

  async #mouse(type, x, y) {
    await this.cdp.send('Input.dispatchMouseEvent', { type, x, y, button: type == 'mouseMoved' ? 'none' : 'left', buttons: type == 'mousePressed' ? 1 : 0, clickCount: type == 'mouseMoved' ? 0 : 1 });
  }

  async #click({ x, y }) {
    await this.#mouse('mouseMoved', x, y);
    await this.#mouse('mousePressed', x, y);
    await this.#mouse('mouseReleased', x, y);
  }

  async #key(key, code, vk) {
    for(const type of ['keyDown', 'keyUp']) await this.cdp.send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: vk, text: type == 'keyDown' && key == 'Enter' ? '\r' : undefined });
  }

  /* the first truthy answer of `get`, asked `n` times 200 ms apart: a site shows things late */
  async #poll(get, n = 10) {
    let v = await get();
    for(let i = 1; i < n && !v; i++) {
      await sleep(200);
      v = await get();
    }
    return v;
  }

  /** the open chat { id, href }, null on a site's home page */
  async current() {
    const href = await this.#eval('location.href');
    const id = href && this.path.test(new URL(href).pathname) ? chatId(href) : null;
    return id ? { id, href } : null;
  }

  /* page-side expression: the visible sidebar entries (a chat link by path, or an entry without href) */
  get #entries() {
    return `[...document.querySelectorAll(${JSON.stringify(this.entry)})].filter(a => a.offsetParent && (!a.href || new RegExp(${JSON.stringify(this.path.source)}).test(new URL(a.href).pathname)))`;
  }

  /* page-side expression: the sidebar entry of chat `c`, by address, else row id, else its text */
  #entryOf(c) {
    const test = c.href ? `e.href == ${JSON.stringify(c.href)}` : c.id ? `${ROW_ID}(e) === ${JSON.stringify(c.id)}` : `e.innerText.includes(${JSON.stringify(c.designator ?? c.title)})`;
    return `${this.#entries}.find(e => ${test})`;
  }

  /* the sidebar entry of the open chat: by id, else the entry the site marks active */
  async #open() {
    const cur = await this.current();
    if(!cur) return null;
    const all = await this.list();
    return all.find(e => e.id === cur.id) ?? all.find(e => !e.href && e.active) ?? null;
  }

  /** the chats of the rendered sidebar: [{ id (null if the entry has no address), designator, title, href }] */
  async list() {
    const rows = (await this.#eval(`${this.#entries}.map(a => ({ href: a.href || null, id: a.href ? null : ${ROW_ID}(a), title: a.innerText.trim().split('\\n')[0], active: /active|current|selected/i.test(a.className) || a.getAttribute('aria-current') == 'page' }))`)) ?? [];
    const seen = new Set();
    const out = [];
    for(const { href, id: row, title, active } of rows) {
      const id = href ? chatId(href) : row;
      if(href && (!id || !/\d/.test(id))) continue; /* /chat/history is a page, not a chat */
      if(id && seen.has(id)) continue;
      if(id) seen.add(id);
      out.push({ id, designator: idIn(title), title, href, active });
    }
    return out;
  }

  /** the one sidebar entry `ref` names: a designator, a chat id or a chat URL; null if none, throws if several */
  async find(ref) {
    const all = await this.list();
    const want = idIn(ref) ?? (/^https?:/.test(ref) ? chatId(ref) : ref);
    const hit = all.filter(c => (idIn(ref) ? c.designator === want : c.id === want));
    if(hit.length > 1) throw new Error(`ambiguous: ${hit.length} chats match "${ref}"`);
    return hit[0] ?? null;
  }

  /** a fresh chat page of the site (the chat gets its id and sidebar entry after the first prompt) */
  async create() {
    await this.cdp.send('Page.navigate', { url: this.site.home });
    await sleep(500);
    return (await this.#waitInput()) ? { ok: true } : { ok: false, why: 'the start page shows no prompt box' };
  }

  async #waitInput(ms = 20000) {
    const sel = JSON.stringify(this.site.input);
    for(const end = Date.now() + ms; Date.now() < end; await sleep(300)) if(await this.#eval(`!![...document.querySelectorAll(${sel})].find(e => e.offsetParent)`)) return true;
    return false;
  }

  /** open the chat `ref` in this tab (navigate to its address, or click its entry if it has none) */
  async select(ref) {
    const c = await this.find(ref);
    if(!c) return { ok: false, why: `no chat "${ref}" in the sidebar` };
    if(c.href) await this.cdp.send('Page.navigate', { url: c.href });
    else {
      const at = await this.#entryRect(c);
      if(!at) return { ok: false, why: 'the sidebar entry is not on the page' };
      await this.#click(at);
    }
    await sleep(800);
    await this.#waitInput();
    let now = null;
    const there = async () => (now = await this.current()) && (!c.id || now.id === c.id);
    return (await this.#poll(there, 25)) ? { ok: true, id: now.id } : { ok: false, why: `the tab shows ${now?.id ?? 'no chat'} after the select` };
  }

  /* centre of the sidebar entry of chat `c` */
  #entryRect(c) {
    return this.#eval(`(() => { const a = ${this.#entryOf(c)};
      if(!a) return null; a.scrollIntoView({ block: 'nearest' }); const r = a.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  }

  /* hover the entry of chat `c`, open its "..." menu and click the item matching `re`; returns { ok } or why */
  async #menu(c, re, done = null) {
    const rect = await this.#entryRect(c);
    if(!rect) return { ok: false, why: 'the sidebar entry of the chat is not on the page (sidebar closed?)' };
    const entry = this.#entryOf(c);

    await this.#mouse('mouseMoved', rect.x, rect.y);
    await sleep(300);
    const btn = await this.#eval(`(() => { const a = ${entry}; const sel = ${JSON.stringify(this.more)};
      const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility != 'hidden'; };
      for(let n = a, d = 0; n && d < 4; n = n.parentElement, d++) {
        const c = [...n.querySelectorAll(sel)].filter(e => e != a && !e.contains(a) && vis(e));
        if(c.length) { const b = c.map(e => e.getBoundingClientRect()).sort((x, y) => y.right - x.right)[0]; return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; }
      }
      return null; })()`);
    if(!btn) return { ok: false, why: 'no "..." button on the sidebar entry' };

    await this.#click(btn);
    await sleep(200);
    const at = await this.#poll(() => this.#find(re, '[role=menuitem], [class*=menu-item], [class*=menuitem], li, div, span, button'));
    if(!at) {
      /* `done` is the item the menu shows when there is nothing left to do */
      const already = done && (await this.#find(done, '[role=menuitem], [class*=menu-item], [class*=menuitem], li, div, span, button'));
      await this.#key('Escape', 'Escape', 27).catch(() => {});
      if(already) return { ok: true };
      return { ok: false, why: `the menu has no item matching ${re}` };
    }
    await this.#click(at);
    return { ok: true };
  }

  /* centre of the smallest visible element among `sel` whose text matches the regex source `re` */
  #find(re, sel) {
    return this.#eval(`(() => { const re = new RegExp(${JSON.stringify(re)}, 'i');
      const c = [...document.querySelectorAll(${JSON.stringify(sel)})].filter(e => e.offsetParent && e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && re.test(e.innerText.trim()) && !e.querySelector('[role=menuitem]'));
      if(!c.length) return null; const r = c.map(e => e.getBoundingClientRect()).sort((x, y) => x.width * x.height - y.width * y.height)[0]; return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  }

  /** rename chat `ref` (null = the open chat) to `title`; checks the sidebar afterwards */
  async rename(ref, title) {
    const c = await this.#poll(() => (ref ? this.find(ref) : this.#open()), 40);
    if(!c) return { ok: false, why: 'no such chat' };
    const same = e => (c.id ? e.id == c.id : e.title == c.title);
    const read = async () => (await this.list()).find(same)?.title ?? null;
    /* the whole title: the designator stays when only the name after it changes */
    const words = t => String(t ?? '').replace(/\s+/g, ' ').trim();
    const named = t => words(t) === words(title);
    if(named(await read())) return { ok: true };

    const m = await this.#menu(c, this.item.rename);
    if(!m.ok) return m;

    /* the site's own field, else the focused one or a visible text input, never the composer */
    await sleep(200);
    const editing = await this.#poll(() => this.#eval(`(() => { const own = ${JSON.stringify(this.field)}, composer = ${JSON.stringify(this.site.input)};
      const ok = e => e && (e.tagName == 'INPUT' || e.tagName == 'TEXTAREA' || e.isContentEditable) && (own || e != document.querySelector(composer));
      let e = own ? document.querySelector(own) : document.activeElement;
      if(!own && !ok(e)) e = [...document.querySelectorAll('input:not([type=hidden]):not([type=checkbox]):not([type=radio]), [contenteditable=true]')].find(x => x.offsetParent && !x.matches(composer) && ok(x));
      if(!ok(e)) return false; e.focus(); if(e.select) e.select(); else { const r = document.createRange(); r.selectNodeContents(e); const s = getSelection(); s.removeAllRanges(); s.addRange(r); } return true; })()`));
    const fail = async why => {
      await this.#key('Escape', 'Escape', 27).catch(() => {});
      return { ok: false, why };
    };
    if(!editing) return fail('Rename opened no text field');

    await this.cdp.send('Input.insertText', { text: title });
    await sleep(150);
    if(this.save) {
      const at = await this.#eval(`(() => { const e = document.querySelector(${JSON.stringify(this.save)}); if(!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      if(!at) return fail('the rename dialog has no save button');
      await this.#click(at);
    } else await this.#key('Enter', 'Enter', 13);

    let now = null;
    if(await this.#poll(async () => named((now = await read())), 25)) return { ok: true };
    return fail(`the sidebar shows "${String(now).slice(0, 40)}" after the rename`);
  }

  /** pin (on) or unpin chat `ref`; already being so is ok */
  async pin(ref, on = true) {
    const c = await this.#poll(() => this.find(ref), 40);
    if(!c) return { ok: false, why: `no chat "${ref}" in the sidebar` };
    const [want, other] = on ? [this.item.pin, this.item.unpin] : [this.item.unpin, this.item.pin];
    const m = await this.#menu(c, want, other);
    return m.ok ? { ok: true } : m;
  }

  /** give the open chat a new designator (plus `session`) and return { ok, id (the designator), title } */
  async designate(session = null) {
    const id = newId();
    const title = session ? `${id} ${String(session).replace(/\s+/g, ' ').trim().slice(0, 24)}` : id;
    const r = await this.rename(null, title);
    return r.ok ? { ok: true, id, title } : r;
  }

  /** delete chat `ref`; only a chat with a designator in its title unless `force`, and never one that holds
      a generated image */
  async delete(ref, { force = false } = {}) {
    const c = await this.#poll(() => this.find(ref), 40);
    if(!c) return { ok: false, why: `no chat "${ref}" in the sidebar` };
    if(!c.designator && !force) return { ok: false, why: 'the chat has no designator (not made by the bridge); pass { force: true } to delete it' };

    if(holdsImages(c.id)) return { ok: false, why: 'the chat holds images the bridge made, it is never deleted' };

    const m = await this.#menu(c, this.item.delete);
    if(!m.ok) return m;

    /* a confirmation dialog, if the site asks for one */
    await sleep(400);
    const ok = await this.#poll(() => this.#find(this.item.confirm, this.confirm), 5);
    if(ok) await this.#click(ok);
    const gone = async () => !(await this.list()).some(e => (c.id ? e.id == c.id : e.title == c.title));
    return (await this.#poll(gone, 25)) ? { ok: true } : { ok: false, why: 'the chat is still in the sidebar after the delete' };
  }
}
