/* The cache of a chat: every turn ever seen, each with an id given once (doc/PLANNER.md section 1). A journal is
   { start, next, turns: [{ id, seq, role, origin, text, key, completed_at, replaces, gone, gap, backfill }],
     typed: [{ id, text }], fromStart, gapNext, missed, chat }
   `gap` marks a turn whose predecessor was not read, `backfill` one read after newer ones, `fromStart` that turns[0]
   begins the chat, `gapNext` that the next turn added follows a gap, `missed` the last turn searched for in vain
   `typed` holds prompts of the bridge that are not listed yet, `gone` marks a turn that was edited away, `shown` is
   a bridge's prompt as the page renders it, where that differs */

import { blocksOf } from './blocks.js';
import { CHATS_DIR, replaceFile } from './store.js';
import { loadFile } from 'std';

const squash = t => String(t ?? '').replace(/\s+/g, ' ').trim();

const newTurnId = () => 'turn_' + Array.from({ length: 4 }, () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0')).join('');

export function newJournal() {
  const start = Math.floor(Date.now() / 1000);
  return { start, next: start, turns: [], typed: [] };
}

/* the turns that are still part of the chat, oldest first */
export const branch = j => j.turns.filter(t => !t.gone);

/* a turn { role, text, key } of the page against one of the journal. What the bridge typed may show cut short */
function same(page, entry) {
  if(page.role != entry.role || (page.key != null && entry.key != null && page.key != entry.key)) return false;
  const a = squash(page.text),
    b = squash(entry.text);
  return a == b || (entry.shown != null && a == squash(entry.shown)) || (entry.origin == 'bridge' && !!a && b.startsWith(a));
}

/* `turn` of the page as an entry that follows `prev` */
function entryOf(j, turn, prev, at) {
  const origin = turn.role == 'user' ? (turn.origin ?? 'user') : prev?.role == 'user' ? prev.origin : (turn.origin ?? 'user');
  return { id: turn.id ?? newTurnId(), seq: j.next++, role: turn.role, origin, text: turn.text, key: turn.key ?? null, completed_at: at, replaces: turn.replaces ?? null, ...(turn.complete === false ? { complete: false } : {}), ...(turn.flags?.length ? { flags: turn.flags } : {}) };
}

function add(j, turn, at) {
  const entry = entryOf(j, turn, branch(j).at(-1), at);
  if(j.gapNext) entry.gap = true;
  delete j.gapNext;
  j.turns.push(entry);
  return entry;
}

/* older turns of the page, put before the entry `next` */
function backfill(j, turns, next, at) {
  const i = j.turns.indexOf(next);
  let prev = j.turns.slice(0, i).findLast(t => !t.gone);

  j.turns.splice(i, 0, ...turns.map(t => (prev = { ...entryOf(j, claim(j, t), prev, at), backfill: true })));
}

/* the noted prompt that `turn` shows, taken off the list */
function claim(j, turn) {
  const i = turn.role == 'user' ? j.typed.findIndex(t => same(turn, { role: 'user', origin: 'bridge', text: t.text })) : -1;
  return i < 0 ? turn : { ...turn, id: j.typed.splice(i, 1)[0].id, origin: 'bridge' };
}

/* where page[0] falls in the journal's branch: { at, n } with n turns in common, null if there is none */
function overlap(page, old) {
  let best = null;
  for(let at = old.length - 1; at > -page.length; at--) {
    const len = Math.min(page.length + Math.min(at, 0), old.length - Math.max(at, 0));
    let n = 0;
    while(n < len && same(page[Math.max(-at, 0) + n], old[Math.max(at, 0) + n])) n++;
    if(!n) continue;
    const whole = n == len;
    if(!best || whole > best.whole || (whole == best.whole && n > best.n)) best = { at, n, whole };
  }
  return best;
}

/* the turns a page can show: a site without a selector for user turns shows the replies only */
const visible = (j, users) => (users ? branch(j) : branch(j).filter(t => t.role == 'assistant'));

const keyed = (page, entry) => page.key != null && entry.key != null;

/* one short turn ("ok", "continue") does not show where a page belongs: it takes two in a row, a key, a cache of
   one turn, or both sides starting the chat */
const strong = (m, page, old, fromStart) => !!m && (m.n > 1 || keyed(page[Math.max(-m.at, 0)], old[Math.max(m.at, 0)]) || (m.at == 0 && (old.length == 1 || fromStart)));

/* all of the page is in the cache: nothing new, whatever its length */
const inside = (m, page) => !!m && m.at >= 0 && m.n == page.length;

/* true if `page` can be added without searching: it meets the cache, or there is nothing to meet */
export function placed(j, page, users = true) {
  const old = visible(j, users),
    m = overlap(page, old);

  return !old.length || !page.length || inside(m, page) || strong(m, page, old, j.fromStart && page[0].key === 0);
}

/* the next turn added follows turns that were not read */
export const missing = j => void (j.gapNext = true);

/* the turns shown between the two sides of a gap are added there, if the page shows both sides */
function fillGaps(j, page, at) {
  let changed = false;

  for(const right of branch(j).filter(t => t.gap)) {
    const old = branch(j),
      gi = old.indexOf(right);

    for(let i = page.length - 2; gi > 0 && i >= 0; i--) {
      let n = 0;
      while(n <= i && n < gi && same(page[i - n], old[gi - 1 - n]) && !(n && old[gi - n].gap)) n++;
      if(!n || (n < 2 && !keyed(page[i], old[gi - 1]))) continue;

      let k = i + 1,
        len = 0;
      for(; k < page.length; k++) {
        for(len = 0; k + len < page.length && gi + len < old.length && same(page[k + len], old[gi + len]) && !(len && old[gi + len].gap); ) len++;
        if(len > 1 || (len && keyed(page[k], right))) break;
      }
      if(k == page.length) continue;

      backfill(j, page.slice(i + 1, k), right, at);
      delete right.gap;
      changed = true;
      break;
    }
  }
  return changed;
}

/* adds what the page shows and the journal lacks. `page` = complete turns only, `fromStart` = page[0] is known to
   be the first turn of the chat, `reload` = the page is the whole chat, read on request. A page that meets nothing
   is added after a gap. Returns true if the journal changed */
export function sync(j, page, fromStart, at, users = true, reload = false) {
  if(!page.length) return false;

  let changed = users && fillGaps(j, page, at),
    old = visible(j, users),
    m = overlap(page, old),
    fresh = page,
    replaced = null;

  if(fromStart && (!old.length || (reload && !j.fromStart))) (j.fromStart = true), (changed = true);

  if(inside(m, page)) {
    delete j.gapNext;
    return changed;
  }

  if(old.length && (strong(m, page, old, j.fromStart && fromStart) || (reload && m))) {
    delete j.gapNext;
    if(m.at < 0) {
      backfill(j, page.slice(0, -m.at), old[0], at);
      delete old[0].gap;
      if(fromStart) j.fromStart = true;
      changed = true;
    }
    fresh = page.slice(Math.max(-m.at, 0) + m.n);
    if(!fresh.length) return changed; /* the window shows nothing new */
    replaced = old[Math.max(m.at, 0) + m.n] ?? null;
  } else if(old.length) {
    if(reload && fromStart) replaced = old[0];
    else j.gapNext = true;
  }

  if(replaced) {
    const all = branch(j);
    for(const t of all.slice(all.indexOf(replaced))) t.gone = true;
  }
  for(const t of fresh) add(j, { ...claim(j, t), replaces: replaced?.id }, at), (replaced = null);
  return true;
}

/* notes a prompt the bridge sends, once: not again while it is noted or listed and unanswered */
export function typed(j, text) {
  const last = branch(j).at(-1);
  if(j.typed.some(t => squash(t.text) == squash(text)) || (last?.role == 'user' && last.origin == 'bridge' && squash(last.text) == squash(text))) return;
  j.typed = [...j.typed.slice(-19), { id: newTurnId(), text }];
}

/* a turn the bridge typed and read: its ids { user, assistant }. `again` = it was asked before, so the journal may
   hold it, or its prompt alone. `shown` = the prompt as the page renders it, `complete` false = the reply was cut.
   `cursor` in the result is that of the reply */
export function confirm(j, prompt, reply, again, at, shown = null, complete = true, flags = []) {
  const ids = (user, a) => ({ user: user.id, assistant: a.id, cursor: `c_${a.seq}` });
  const [u, a] = branch(j).slice(-2);
  const is = (t, role, text) => t?.role == role && squash(t.text) == squash(text);
  if(again && is(u, 'user', prompt) && is(a, 'assistant', reply)) {
    if(complete) delete a.complete;
    return ids(u, a);
  }
  const asked = branch(j).at(-1);
  let user = again && is(asked, 'user', prompt) ? asked : null;
  if(!user) {
    user = add(j, { ...claim(j, { role: 'user', text: prompt }), origin: 'bridge' }, at);
    if(shown != null && squash(shown) != squash(prompt)) user.shown = shown;
  }
  return ids(user, add(j, { role: 'assistant', text: reply, complete, flags }, at));
}

/* what a client is told about the place of a turn */
export const marks = t => ({ ...(t.gap ? { gap_before: true } : {}), ...(t.backfill ? { backfill: true } : {}) });

/* the turns after cursor `after` (null: none, 0: all): { data, cursor, has_more }, null for an unknown cursor */
export function since(j, after, limit = 100) {
  if(after != null && after != 0 && (after < j.start - 1 || after >= j.next)) return null;
  /* by seq, a filled gap puts newer ones in the middle */
  const list = after == null ? [] : j.turns.filter(t => t.seq > after).sort((a, b) => a.seq - b.seq);
  const data = list.slice(0, limit);
  return {
    data: data.map(t => ({ id: t.id, seq: t.seq, role: t.role, origin: t.origin, content: [{ type: t.role == 'assistant' ? 'output_text' : 'input_text', text: t.text }], chars: t.text.length, completed_at: t.completed_at, replaces: t.replaces, flags: t.flags ?? [], blocks: blocksOf(t.text), complete: t.complete !== false, ...marks(t) })),
    cursor: `c_${data.length ? data.at(-1).seq : (after ?? j.next - 1)}`,
    has_more: list.length > limit,
  };
}

/* the journal of a watched chat , changed with `use` and saved; no await in here, so writers cannot
   interleave. `use` returns { save, value } */
export const journalFile = conv => `${CHATS_DIR}/watch/${conv}.json`;

export function withJournal(conv, use) {
  let j;
  try {
    j = JSON.parse(loadFile(journalFile(conv)));
  } catch(e) {}
  const fresh = !j;
  j ??= newJournal();
  const { save, value } = use(j);
  if(save || fresh) replaceFile(journalFile(conv), JSON.stringify(j));
  return value;
}
