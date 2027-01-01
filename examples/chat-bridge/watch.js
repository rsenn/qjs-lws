/* The turns of a watched chat, each with an id given once (doc/PLANNER.md section 1). A journal is
   { start, next, turns: [{ id, seq, role, origin, text, key, completed_at, replaces, gone }], typed: [{ id, text }] }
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

function add(j, turn, at) {
  const last = branch(j).pop();
  const origin = turn.role == 'user' ? (turn.origin ?? 'user') : last?.role == 'user' ? last.origin : (turn.origin ?? 'user');
  const entry = { id: turn.id ?? newTurnId(), seq: j.next++, role: turn.role, origin, text: turn.text, key: turn.key ?? null, completed_at: at, replaces: turn.replaces ?? null, ...(turn.complete === false ? { complete: false } : {}), ...(turn.flags?.length ? { flags: turn.flags } : {}) };
  j.turns.push(entry);
  return entry;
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

/* true if `page` can be placed: it shares a turn with the journal, or there is nothing to share */
export const joins = (j, page, users = true) => !visible(j, users).length || !page.length || !!overlap(page, visible(j, users));

/* adds what the page shows and the journal lacks. `page` = complete turns only, `fromStart` = page[0] is known to
   be the first turn of the chat. Returns true if the journal changed */
export function sync(j, page, fromStart, at, users = true) {
  const old = visible(j, users),
    m = overlap(page, old);
  let fresh = page,
    replaced = null;

  if(m) {
    const next = Math.max(-m.at, 0) + m.n,
      pos = Math.max(m.at, 0) + m.n;
    fresh = page.slice(next);
    if(!fresh.length) return false; /* the window shows nothing new */
    replaced = old[pos] ?? null;
  } else if(old.length && fromStart) replaced = old[0];

  if(!fresh.length) return false;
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

/* the turns after cursor `after` (null: none, 0: all): { data, cursor, has_more }, null for an unknown cursor */
export function since(j, after, limit = 100) {
  if(after != null && after != 0 && (after < j.start - 1 || after >= j.next)) return null;
  const list = after == null ? [] : j.turns.filter(t => t.seq > after);
  const data = list.slice(0, limit);
  return {
    data: data.map(t => ({ id: t.id, seq: t.seq, role: t.role, origin: t.origin, content: [{ type: t.role == 'assistant' ? 'output_text' : 'input_text', text: t.text }], chars: t.text.length, completed_at: t.completed_at, replaces: t.replaces, flags: t.flags ?? [], blocks: blocksOf(t.text), complete: t.complete !== false })),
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
