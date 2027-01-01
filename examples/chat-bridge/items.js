/* GET /v1/conversations/{id}/items: the history of a chat from its cache, brought up to the page first
   (doc/PLANNER.md, "One cache per chat"). No imports of its own */

import { withBlocks } from './blocks.js';
import { marks } from './watch.js';

const item = t => ({ ...(t.complete === false ? { complete: false } : {}), id: t.id, type: 'message', status: 'completed', role: t.role, content: [t.role == 'assistant' ? { type: 'output_text', text: t.text, annotations: [] } : { type: 'input_text', text: t.text }], ...marks(t) });

/**
 * @param {URLSearchParams} query   limit, order, after, scroll (0: never move the page, 1: load the whole chat again)
 * @param {object} o
 *   cache    () => { turns, fromStart }, the turns of the chat in its order
 *   busy     true while a completion holds the chat
 *   url      the chat has an address
 *   read     async scroll => { behind, incomplete, growing }, brings the cache up to the page; `growing` is the
 *            turn { role, text } still being written
 *
 * @returns {Promise<{ data, has_more, reaches_start, gaps, warning } | { missing: string }>}
 */
export async function itemsPage(query, o) {
  const limit = Math.min(100, Math.max(1, +query.get('limit') || 20)),
    after = query.get('after'),
    scroll = { 0: false, 1: true }[query.get('scroll')] ?? null;
  let growing, warning;

  if(after || !o.url) {
    /* the next page of a listing: no new look */
  } else if(o.busy && o.cache().turns.length) warning = 'a reply is being read in this chat, this is the cache of an earlier read';
  else
    try {
      const r = await o.read(scroll);
      growing = r.growing;
      if(r.behind) warning = 'the page does not join the cache and was not scrolled back';
      else if(r.incomplete) warning = 'the history is incomplete, not all of a long chat could be read';
    } catch(e) {
      if(e.code != 'browser_unreachable' || !o.cache().turns.length) throw e;
      warning = 'the browser is away, this is the cache of an earlier read';
    }

  const { turns, fromStart } = o.cache();
  const all = turns.map(item);
  if(growing) all.push(item({ ...growing, id: 'turn_growing', complete: false }));

  const list = query.get('order') == 'asc' ? all : all.reverse();
  const from = after ? list.findIndex(x => x.id == after) + 1 : 0;
  if(after && !from) return { missing: after };

  return { data: list.slice(from, from + limit).map(withBlocks), has_more: from + limit < list.length, reaches_start: !!fromStart, gaps: turns.filter(t => t.gap).length, warning };
}
