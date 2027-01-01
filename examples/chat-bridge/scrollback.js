/*
 * scrollback.js: the turns of a chat further back than the page shows
 */
import { sleep } from './chat.js';
import { BridgeError } from './errors.js';

/* how long a chat is scrolled back through before what is there is taken */
const READ_MS = 240_000;

/* waits for the turns of an opened chat to stop changing, up to `ms` while `ok` does not hold */
export async function settledTurns(chat, ok, ms = 10000) {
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

/* the turns if the chat ends in the reply the client got (`rec`, the record of the chat) and nothing is being
   generated: then there is nothing to wait for before typing. else null */
export async function atRest(chat, rec) {
  if(!rec?.delivered) return null;
  const turns = await chat.readTurns(),
    last = turns.at(-1);
  return last?.role == 'assistant' && last.content == rec.reply && !(await chat.readReply()).busy ? turns : null;
}

/* `list` with what an older window `now` adds in front of it: the two are joined where they overlap */
function joinOlder(now, list) {
  const same = (a, b) => a.role == b.role && a.content == b.content;
  const at = (hay, needle, i) => needle.every((t, j) => hay[i + j] && same(hay[i + j], t));

  for(let k = Math.min(now.length, list.length); k > 0; k--) if(at(list, now.slice(-k), 0)) return [...now.slice(0, -k), ...list];
  if(!now.length || list.some((_, i) => at(list, now, i))) return list; /* nothing new in it */
  return [...now, ...list];
}

/* the turns further back than `turns`, scrolled into view until `found` or the start of the chat. A site may drop the
   newer ones meanwhile (deepseek, which keys its messages, and chatgpt, which does not), so they are collected.
   With `loadedOnly` it ends at the top of what is loaded, older history of the site is not waited for, and on a site
   that keeps its elements what it adds meanwhile is left out. `check` is
   awaited after every step and throws to end the read. Throws once the tab is interrupted: its client is gone, and a
   part of the chat is not to be taken for it */
export async function olderTurns(chat, turns, found, { loadedOnly = false, check } = {}) {
  if(!turns.length || found(turns)) return turns;
  const keyed = turns.every(t => t.key != null);
  const all = new Map(turns.map(t => [t.key, t]));
  let list = turns,
    seen = JSON.stringify(turns);
  const end = Date.now() + READ_MS;
  const loaded = new Set(turns.map(t => t.el));
  let top = false, /* the top of what is loaded was reached by the step before */
    more = false; /* the site has loaded older turns since */

  for(let idle = 0; idle < 3 && !found(list); ) {
    if(chat.stopped) {
      await chat.scroll();
      throw new BridgeError('client_closed', 'the client closed the request');
    }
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
    await check?.();
    seen = JSON.stringify(now);
    const size = list.length;
    if(keyed) {
      for(const t of now) all.set(t.key, t);
      list = [...all.values()].sort((a, b) => a.key - b.key);
    } else if(chat.site.keeps) {
      /* every element is still there, those off screen emptied */
      const had = new Map(list.map(t => [t.el, t.content]));
      for(const t of now) t.content ||= had.get(t.el) ?? '';
      if(loadedOnly) {
        const own = now.filter(t => loaded.has(t.el));
        more ||= own.length < now.length;
        now = own;
      }
      if(now.length) list = now;
    } else list = joinOlder(now, list);
    const grew = list.length > size;
    idle = moved || grew ? 0 : idle + 1;
    /* one step more at the top, its window may be drawn late. What the site loads by then is not followed */
    if(loadedOnly && (top || !moved || (more && list[0].content))) break;
    top = chat.atTop;
  }
  await chat.scroll();
  if(chat.site.keeps && list.some(t => !t.content)) {
    list = list.filter(t => t.content);
    list.incomplete = true;
  }
  if(keyed && list.some((t, i) => i && t.key - list[i - 1].key > 1)) list.incomplete = true;
  return list;
}
