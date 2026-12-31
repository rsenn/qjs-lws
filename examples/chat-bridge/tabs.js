/**
 * tabs: which browser tab holds which chat, for which session, owned by which bridge. One file per tab, so bridges
 * sharing a browser do not overwrite each other. No imports of its own besides QuickJS (installed next to
 * chat-bridge.js). See doc/DESIGN.md, "Sessions, chats and tabs".
 *
 * record: { browser: 'host:port', target, site, session, url, pid, at }
 */
import { mkdir, readdir, readlink, remove, rename, stat } from 'os';
import { loadFile, open } from 'std';
import { chatId } from './chat-name.js';
import { log } from './log.js';

/** the process id of this bridge */
export const ownPid = () => +readlink('/proc/self')[0];

/** true while process `pid` runs */
export const alive = pid => stat(`/proc/${pid}`)[1] == 0;

const file = (dir, target) => `${dir}/${String(target).replace(/[^\w.-]/g, '_')}.json`;

/** every record of the directory, unreadable files are skipped */
export function loadTabs(dir) {
  const list = [];
  for(const name of readdir(dir)[0] ?? []) {
    if(!name.endsWith('.json')) continue;
    try {
      list.push(JSON.parse(loadFile(`${dir}/${name}`)));
    } catch(e) {}
  }
  return list;
}

/** writes the record of one tab, atomically */
export function saveTab(dir, rec) {
  mkdir(dir, 0o700);
  const path = file(dir, rec.target),
    tmp = `${path}.${ownPid()}`,
    f = open(tmp, 'w');
  if(!f) return;
  f.puts(JSON.stringify({ ...rec, at: new Date().toISOString() }));
  f.close();
  rename(tmp, path);
  log('state', 'tab_saved', { target: rec.target, site: rec.site, session: rec.session });
}

/** forgets the tab `target` */
export function dropTab(dir, target) {
  log('state', 'tab_dropped', { target });
  remove(file(dir, target));
}

/**
 * the records of `browser` set right against its pages: a tab that is gone is forgotten, its address is read from
 * the page.
 *
 * @param {object[]} pages  the /json entries of the browser
 * @returns {object[]}      the records that remain
 */
export function reconcile(dir, browser, pages) {
  const open = new Map(pages.map(p => [p.id, p]));
  const list = [];
  for(const rec of loadTabs(dir)) {
    if(rec.browser != browser) continue;
    const page = open.get(rec.target);
    if(!page) dropTab(dir, rec.target);
    else list.push({ ...rec, url: page.url });
  }
  return list;
}

/**
 * the open tab a session goes into: its recorded tab, else one already showing its chat. A tab another live bridge
 * owns, or of another session, is never taken.
 *
 * @returns {string|null}  the target id, null if a new tab is needed
 */
export function sessionTab({ records, pages, site, session, url, pid, isAlive = alive }) {
  const mine = rec => !rec || rec.pid == pid || !isAlive(rec.pid);
  const own = records.find(r => r.site == site && r.session == session && mine(r));
  if(own) return own.target;

  const want = url ? chatId(url) : null;
  if(!want) return null;

  const byTarget = new Map(records.map(r => [r.target, r]));
  const host = new URL(url).host;
  const page = pages.find(p => chatId(p.url) == want && new URL(p.url).host == host && mine(byTarget.get(p.id)) && !byTarget.get(p.id)?.session);
  return page?.id ?? null;
}

/* whether a tab holding this conversation is about to be free: its client left, or it is answered and still being
   recorded. The next turn waits for it, another tab would start a second chat and replay the history */
export const comingFree = (pool, messages, model) => pool.some(c => c.busy && (c.stopped || c.closing) && c.continues(messages, model));
