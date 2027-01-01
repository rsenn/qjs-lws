/* GET /v1/conversations/{id}/items: the history of a chat from its saved copy and its page (doc/PLANNER.md,
   "Reading without scrolling"). No imports of its own */

import { withBlocks } from './blocks.js';
import { CHATS_DIR, replaceFile, hash } from './store.js';
import { loadFile } from 'std';
import { line } from './history.js';

const squash = t => String(t ?? '').replace(/\s+/g, ' ').trim();
const alike = (a, b) => a.role == b.role && squash(a.text) == squash(b.text);

/* the saved copy brought up to what the page shows, both [{ role, text }]: null if they do not meet. The page may
   show any window of the chat. The last turn of the copy gives way to the page's, it may have been cut */
export function mergeCopy(copy, shown) {
  if(!shown.length) return copy.length ? copy : null;

  /* a window inside the copy: nothing new */
  for(let at = 0; at + shown.length <= copy.length; at++) if(shown.every((t, i) => alike(t, copy[at + i]))) return copy;

  for(let at = 0; at < copy.length; at++) {
    const n = copy.length - at;
    let same = 0;
    while(same < n && same < shown.length && alike(shown[same], copy[at + same])) same++;
    if(same && (same == n || (same == n - 1 && shown.length >= n))) return [...copy.slice(0, at), ...shown];
  }

  /* a page that holds all of the copy and older turns before it */
  if(copy.length) for(let at = 1; at + copy.length <= shown.length; at++) if(copy.every((t, i) => alike(t, shown[at + i]))) return shown;

  return null;
}

const turnOf = item => ({ role: item.role, text: item.content?.[0]?.text, complete: item.complete });

/**
 * @param {URLSearchParams} query   limit, order, after, scroll (0: never move the page, 1: read it all again)
 * @param {object} o
 *   copy     the saved items
 *   full     true if the copy came from a read of the whole chat
 *   busy     true while a completion holds the chat
 *   url      the chat has an address
 *   read     async (scroll, meets) => the page's turns [{ role, text }], with .all, .generating, .incomplete
 *   make     (turn, index, complete) => item
 *   save     (items, full)
 *
 * @returns {Promise<{ data, has_more, warning } | { missing: string }>}
 */
export async function itemsPage(query, o) {
  const limit = Math.min(100, Math.max(1, +query.get('limit') || 20)),
    after = query.get('after'),
    scroll = { 0: false, 1: true }[query.get('scroll')] ?? null;
  let all = o.copy,
    warning;

  if(after || !o.url) {
    /* the next page of a listing: the copy it was made from */
  } else if(o.busy && all.length) warning = 'a reply is being read in this chat, this is the copy of an earlier read';
  else
    try {
      const copy = o.copy.map(turnOf);
      const turns = await o.read(scroll, shown => o.full && !!mergeCopy(copy, shown));
      let list = turns,
        full = turns.all && !turns.incomplete;
      if(!turns.all) {
        list = mergeCopy(copy, turns);
        full = o.full && !!list;
        if(!full) warning = 'not the whole chat: the page was not scrolled back';
        list ??= turns;
      } else if(turns.incomplete) warning = 'the history is incomplete, not all of a long chat could be read';
      const last = list.length - 1;
      all = list.map((t, i) => o.make(t, i, t.complete !== false && !(i == last && turns.generating && t.role == 'assistant')));
      /* a window that does not meet the copy must not replace it */
      if(turns.all || full || !o.copy.length) o.save(all, !!full);
    } catch(e) {
      if(e.code != 'browser_unreachable' || !all.length) throw e;
      warning = 'the browser is away, this is the copy of an earlier read';
    }

  const list = query.get('order') == 'asc' ? all : [...all].reverse();
  const from = after ? list.findIndex(x => x.id == after) + 1 : 0;
  if(after && !from) return { missing: after };

  return { data: list.slice(from, from + limit).map(withBlocks), has_more: from + limit < list.length, warning };
}

/* the turns the bridge typed and read, one file per conversation */
export const itemsFile = conv => `${CHATS_DIR}/items/${conv}.json`;

export function loadItems(conv) {
  try {
    return JSON.parse(loadFile(itemsFile(conv)) ?? '[]');
  } catch(e) {
    return [];
  }
}

export const item = (conv, at, role, text, complete = true) => ({ ...(complete ? {} : { complete }), id: `msg_${hash(`${conv} ${at} ${text}`)}`, type: 'message', status: 'completed', role, content: [role == 'assistant' ? { type: 'output_text', text, annotations: [] } : { type: 'input_text', text }] });

/* `complete` false: the last message is a cut reply */
export function addItems(conv, messages, complete = true) {
  const items = loadItems(conv);
  for(const [i, m] of messages.entries()) items.push(item(conv, items.length, m.role == 'tool' ? 'user' : m.role, line(m), complete || i < messages.length - 1));
  replaceFile(itemsFile(conv), JSON.stringify(items));
}
