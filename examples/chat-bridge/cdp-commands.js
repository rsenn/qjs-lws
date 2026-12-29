/**
 * cdp-commands: async command pattern for CDP browser/page actions and state reads.
 * Designed for QuickJS (qjsm) with zero external dependencies.
 */
import { chatId, idIn } from './chat-name.js';
import { alive, loadTabs, ownPid, reconcile } from './tabs.js';

const BLANK_RE = /^(about:blank|chrome:\/\/(newtab|new-tab-page)\/?|edge:\/\/newtab\/?|brave:\/\/newtab\/?)/;
const sleep = ms => new Promise(r => setTimeout(r, ms));

export function ok(data) {
  return { ok: true, data };
}

export function fail(error, code = 'cdp_error', extra = {}) {
  const err = error instanceof Error ? error : new Error(String(error));
  return { ok: false, error: { code, message: err.message, ...extra, cause: err } };
}

export class CdpCommand {
  name = 'cdp.command';

  async run(ctx) {
    throw new Error(`${this.name}: run() not implemented`);
  }

  async execute(ctx) {
    try {
      const data = await this.run(ctx);
      return ok(data);
    } catch(e) {
      return fail(e, e?.code ?? 'cdp_error');
    }
  }
}

/**
 * Read a structured CDP state snapshot from the context.
 * `includeLastMessage` is opt-in to avoid heavy DOM serialization on hot polls.
 */
export class ReadStateCommand extends CdpCommand {
  name = 'cdp.read_state';

  constructor({ includeLastMessage = false, includeChatTitles = false } = {}) {
    super();
    this.includeLastMessage = includeLastMessage;
    this.includeChatTitles = includeChatTitles;
  }

  async run(ctx) {
    const { cdp, site, targetId = null, browserKey = null, tabsDir = null, getTabs, getActiveTabId } = ctx;
    const pages = getTabs ? await getTabs() : [];
    const tabs = pages.map(p => ({ id: p.id, url: p.url ?? '', title: p.title ?? '', type: p.type ?? 'page' }));
    const activeTabId = getActiveTabId ? await getActiveTabId() : (targetId ?? tabs[0]?.id ?? null);

    if(!cdp || cdp.closed) {
      return {
        disconnected: true,
        tabs,
        activeTabId,
        activeChat: { id: null, url: null },
        chatTitle: null,
        chatTitles: [],
        editboxText: '',
        lastMessage: null,
      };
    }

    const page = await cdp
      .eval(`(() => {
        const inputSel = ${JSON.stringify(site?.input ?? 'textarea')};
        const box = [...document.querySelectorAll(inputSel)].find(e => e.offsetParent);
        const editboxText = box ? String(box.value ?? box.innerText ?? '').trim() : '';
        const href = location.href || '';
        return { href, title: document.title || '', editboxText };
      })()`)
      .catch(() => ({ href: '', title: '', editboxText: '' }));

    const activeChatId = chatId(page.href);
    let chatTitle = null;
    if(activeChatId && site?.rename) {
      const entrySel = ((typeof site.rename === 'object' && site.rename.entry) || 'a[href*="{id}"]').replace('{id}', activeChatId);
      chatTitle = await cdp
        .eval(`(() => {
          const el = [...document.querySelectorAll(${JSON.stringify(entrySel)})].find(e => e.offsetParent);
          return el ? String(el.innerText || '').trim().split('\\n')[0] || null : null;
        })()`)
        .catch(() => null);
    }

    let chatTitles = [];
    if(this.includeChatTitles && ctx.chatsFactory) {
      const chats = ctx.chatsFactory(cdp, site);
      const list = await chats.list().catch(() => []);
      chatTitles = list.map(c => ({ id: c.id ?? null, title: c.title ?? '' }));
    }

    let lastMessage = null;
    if(this.includeLastMessage && site?.reply) {
      lastMessage = await cdp
        .eval(`(() => {
          const sel = ${JSON.stringify(site.reply)};
          const busySel = ${JSON.stringify(site.busy ?? null)};
          const all = [...document.querySelectorAll(sel)];
          const outermost = all.filter(e => !all.some(o => o != e && o.contains(e)));
          const last = outermost[outermost.length - 1];
          if(!last) return null;
          const busy = !!(busySel && document.querySelector(busySel));
          return { role: 'assistant', content: String(last.innerText || '').trim(), busy };
        })()`)
        .catch(() => null);
    }

    const owned = browserKey && tabsDir ? reconcile(tabsDir, browserKey, pages) : [];
    return {
      disconnected: false,
      tabs,
      activeTabId,
      activeChat: { id: activeChatId, url: page.href || null },
      chatTitle: chatTitle ?? (page.title || null),
      chatTitles,
      editboxText: page.editboxText,
      lastMessage,
      trackedCount: owned.length,
    };
  }
}

/**
 * Allocate or borrow a browser tab for `siteName`, attach CDP, enable Runtime,
 * and apply focus emulation without stealing user focus.
 */
export class AllocateTabCommand extends CdpCommand {
  name = 'cdp.allocate_tab';

  constructor(siteName, { newTabs = false } = {}) {
    super();
    this.siteName = siteName;
    this.newTabs = newTabs;
  }

  async run(ctx) {
    const { site, browserKey, tabsDir, getTabs, ensureBrowserCdp, attachTarget, pid = ownPid() } = ctx;
    if(!site) throw new Error(`unknown site: ${this.siteName}`);

    const pages = await getTabs();
    let targetId = null;
    let borrowed = false;

    if(!this.newTabs) {
      const owned = new Set((ctx.poolTargetIds ?? []));
      if(tabsDir && browserKey) {
        for(const r of loadTabs(tabsDir)) {
          if(r.browser === browserKey && r.pid !== pid && alive(r.pid)) owned.add(r.target);
        }
      }
      const spare = pages.find(t => !owned.has(t.id) && BLANK_RE.test(t.url ?? ''));
      if(spare) {
        targetId = spare.id;
        borrowed = true;
      }
    }

    if(!targetId) {
      const browserCdp = await ensureBrowserCdp();
      const created = await browserCdp.send('Target.createTarget', {
        url: site.home,
        newWindow: false,
        background: true,
      });
      targetId = created.targetId;
    }

    const tab = (await getTabs()).find(t => t.id === targetId) ?? { id: targetId, url: site.home };
    const session = await attachTarget(tab, site);
    if(borrowed) {
      await session.cdp.send('Page.navigate', { url: site.home });
    }
    return { targetId, borrowed, url: tab.url ?? site.home, session };
  }
}

/**
 * Find or open a chat on the target tab, optionally verify no draft is in the editbox,
 * type `prompt` via Input.insertText, and submit with Enter.
 */
export class FindOrPromptChatCommand extends CdpCommand {
  name = 'cdp.find_and_prompt_chat';

  constructor({ url = null, ref = null, prompt, files = [], allowDraft = false, retries = 4 } = {}) {
    super();
    this.url = url;
    this.ref = ref;
    this.prompt = prompt;
    this.files = files;
    this.allowDraft = allowDraft;
    this.retries = retries;
  }

  async run(ctx) {
    const { cdp, site, chat } = ctx;
    if(!cdp || cdp.closed) throw new Error('CDP connection is closed');

    if(chat?.openChat && (this.url || this.ref)) {
      await chat.openChat(this.url, this.ref);
    }
    if(chat?.waitInput) await chat.waitInput();

    if(!this.allowDraft && chat?.keepDraft) {
      await chat.keepDraft();
    }
    if(this.files?.length && chat?.attach) {
      await chat.attach(this.files);
    }

    const before = chat?.readReply ? await chat.readReply() : { count: 0, text: '', busy: false };
    const focused = await cdp.eval(`(() => {
      const e = [...document.querySelectorAll(${JSON.stringify(site.input)})].find(el => el.offsetParent);
      if(!e) return false;
      if((e.value ?? e.innerText ?? '').trim()) return 'busy';
      e.focus();
      return true;
    })()`);
    if(focused === 'busy') {
      const err = new Error('input box already holds text');
      err.code = 'input_busy';
      throw err;
    }
    if(!focused) {
      const err = new Error('prompt input field not found');
      err.code = 'page_changed';
      throw err;
    }

    await cdp.send('Input.insertText', { text: this.prompt });
    await sleep(300);

    let submitted = false;
    for(let i = 0; i < this.retries; i++) {
      for(const type of ['keyDown', 'keyUp']) {
        await cdp.send('Input.dispatchKeyEvent', {
          type,
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          text: type === 'keyDown' ? '\r' : undefined,
        });
      }
      await sleep(300);
      const empty = await cdp.eval(`(() => {
        const e = [...document.querySelectorAll(${JSON.stringify(site.input)})].find(el => el.offsetParent);
        return !e || !(e.value ?? e.innerText ?? '').trim();
      })()`);
      if(empty) {
        submitted = true;
        break;
      }
    }

    const href = await cdp.eval('location.href').catch(() => '');
    return { submitted, url: href, chatId: chatId(href), before };
  }
}

/**
 * Initialize a fresh chat, send the initial prompt, wait for a chat URL if needed,
 * and rename the chat in the sidebar when configured.
 */
export class InitChatPromptRenameCommand extends CdpCommand {
  name = 'cdp.init_chat_prompt_rename';

  constructor({ model = null, prompt, title = null, noRename = false, files = [] } = {}) {
    super();
    this.model = model;
    this.prompt = prompt;
    this.title = title;
    this.noRename = noRename;
    this.files = files;
  }

  async run(ctx) {
    const { cdp, site, chat } = ctx;
    if(chat?.newChat) await chat.newChat(this.model);

    const sent = await new FindOrPromptChatCommand({
      prompt: this.prompt,
      files: this.files,
    }).run(ctx);

    let href = sent.url;
    for(let i = 0; i < 33 && !chatId(href); i++) {
      await sleep(300);
      href = await cdp.eval('location.href').catch(() => '');
    }

    let renamed = false;
    let renameWhy = null;
    if(this.title && !this.noRename && site?.rename && chat?.rename) {
      const targetTitle = idIn(this.title) ? this.title : this.title;
      const res = await chat.rename(targetTitle);
      renamed = !!res?.ok;
      renameWhy = res?.why ?? null;
    }

    return {
      url: href,
      chatId: chatId(href),
      submitted: sent.submitted,
      before: sent.before,
      renamed,
      renameWhy,
    };
  }
}

/**
 * Read a chat's turn history, optionally settling and scrolling older virtualized turns.
 */
export class ReadHistoryCommand extends CdpCommand {
  name = 'cdp.read_history';

  constructor({ settle = true, scrollBack = true, maxMs = 240000 } = {}) {
    super();
    this.settle = settle;
    this.scrollBack = scrollBack;
    this.maxMs = maxMs;
  }

  async run(ctx) {
    const { chat, settledTurnsFn, olderTurnsFn } = ctx;
    if(!chat?.readTurns) throw new Error('chat does not support readTurns');

    let turns = this.settle && settledTurnsFn
      ? await settledTurnsFn(chat, t => t.length > 0)
      : await chat.readTurns();

    if(this.scrollBack && olderTurnsFn) {
      turns = await olderTurnsFn(chat, turns, () => false, this.maxMs);
    }

    return {
      turns,
      incomplete: !!turns?.incomplete,
    };
  }
}
