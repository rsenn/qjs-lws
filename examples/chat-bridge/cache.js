/* Brings the cache of a chat (watch.js) up to its open tab, scrolled back only as far as it takes to meet it
   (doc/PLANNER.md, "One cache per chat") */

import * as journal from './watch.js';
import { withJournal } from './watch.js';
import { olderTurns, settledTurns } from './scrollback.js';
import { chatKey, convId } from './store.js';
import { chatId } from './chat-name.js';
import { unixNow } from './clock.js';
import { BridgeError } from './errors.js';

/* a turn as the client wrote it: without the tool instructions the bridge added to it */
export function ownText(role, text) {
  if(role != 'user') return text;
  const end = 'When no tool is needed, answer in plain text.';
  const at = text.startsWith('You are the language-model engine') ? text.indexOf(end) : -1;
  return (at < 0 ? text : text.slice(at + end.length)).replace(/\s*\(Reminder: if you need a tool,[\s\S]*$/, '').trim();
}

/* the page's turns as the cache holds them */
export const ownTurns = list => list.map(t => ({ role: t.role, text: ownText(t.role, t.content), key: t.key }));

const hostOf = url => /^\w+:\/\/([^/?#]*)/.exec(url ?? '')?.[1];

/* throws unless the tab shows the chat of record `rec`: the same host, site and chat id */
async function onChat(chat, rec) {
  const { href } = await chat.pageState();
  if(hostOf(href) != hostOf(rec.url) || chatKey(rec.site, href) != chatKey(rec.site, rec.url)) throw new BridgeError('page_changed', 'the tab no longer shows the chat of this conversation');
}

/**
 * @param {Chat} chat       the tab, on the chat
 * @param {object} rec      the chat's record
 * @param {object} [o]
 *   shown    the turns on screen (ownTurns), read if not given
 *   growing  the last one is not complete and stays out
 *   scroll   false: the page is not moved
 *   reload   load the whole chat again, waiting for the site
 *
 * @returns {Promise<{ behind, incomplete }>}   `behind`: not joined, and the page was not to be moved
 */
export async function syncChat(chat, rec, { shown, growing = false, scroll = true, reload = false } = {}) {
  const conv = convId(rec),
    key = chatKey(rec.site, rec.url),
    users = !!chat.site.user;
  const done = list => (growing ? list.slice(0, -1) : list).filter(t => t.text);

  await onChat(chat, rec);
  shown ??= ownTurns(await chat.readTurns());

  let turns = shown,
    incomplete = false,
    searched = false;
  const cache = withJournal(conv, j => ({ value: j }));
  const cached = journal.branch(cache).length,
    sig = JSON.stringify(done(shown).at(-1) ?? null),
    joined = !reload && journal.placed(cache, done(shown), users);

  if(!joined && !scroll) return { behind: true, incomplete };

  /* without an id in its address nothing says which chat a scrolled page is */
  const other = cache.chat && cache.chat != key;
  if(scroll && chatId(rec.url) && (reload || !cached || (!joined && !other && cache.missed != sig))) {
    const found = list => !reload && !!cached && journal.placed(cache, done(ownTurns(list)), users);
    chat.phase = 'verify';
    const older = await olderTurns(chat, await chat.readTurns(), found, { loadedOnly: !reload, check: () => onChat(chat, rec) });
    turns = ownTurns(older);
    incomplete = !!older.incomplete;
    searched = true;
  }
  await onChat(chat, rec);

  const page = done(turns),
    fromStart = page[0]?.key === 0 || (reload && searched && !incomplete);

  withJournal(conv, j => {
    const missed = searched && !!cached && !journal.placed(j, page, users);
    const changed = journal.sync(j, page, fromStart, unixNow(), users, reload && searched);
    if(missed) j.missed = sig;
    if(changed) j.chat = key;
    return { save: changed || missed };
  });
  return { behind: false, incomplete };
}

/* the read behind GET .../items: `scroll` false: the page is not moved; null: as far as it takes to meet the cache;
   true: the whole chat is loaded again */
export async function readChat(chat, rec, scroll) {
  chat.phase = 'verify';
  const shown = ownTurns(scroll === false ? await chat.readTurns() : await settledTurns(chat, t => t.length > 0));
  if(scroll !== false && !shown.length) throw new BridgeError('page_changed', 'the chat shows no turn (not loaded, or the reply selector is outdated)');

  const growing = shown.at(-1)?.role == 'assistant' && (await chat.readReply()).busy;
  const result = await syncChat(chat, rec, { shown, growing, scroll: scroll !== false, reload: scroll === true });

  return { ...result, growing: growing ? shown.at(-1) : null };
}
