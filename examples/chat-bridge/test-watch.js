/* Unit tests of the watch journal. Usage: qjsm test-watch.js */
import { branch, confirm, missing, newJournal, placed, since, sync, typed } from './watch.js';

let failed = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) == JSON.stringify(want);
  if(!ok) failed++;
  console.log(ok ? `ok   ${name}` : `FAIL ${name}: ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
};
const u = text => ({ role: 'user', text, key: null }),
  a = text => ({ role: 'assistant', text, key: null });
const list = j => branch(j).map(t => `${t.origin == 'bridge' ? '*' : ''}${t.text}`);

{
  /* a prompt the site refused, asked again: the page shows it twice */
  const j = newJournal();
  confirm(j, 'P', 'p', false, 0);
  typed(j, 'R');
  sync(j, [u('P'), a('p'), u('R')], false, 0);
  const ids = confirm(j, 'R', 'r', false, 0);
  eq('refused and asked again: nothing comes twice', sync(j, [u('P'), a('p'), u('R'), u('R'), a('r')], false, 0), false);
  eq('its ids are the last two', branch(j).slice(-2).map(t => t.id), [ids.user, ids.assistant]);
}
{
  /* asked again after watch listed the prompt while the reply still grew */
  const j = newJournal();
  confirm(j, 'P', 'p', false, 0);
  typed(j, 'U');
  sync(j, [u('P'), a('p'), u('U')], false, 0);
  const listed = branch(j).at(-1).id;
  const ids = confirm(j, 'U', 'reply', true, 0);
  eq('resume: one user turn', list(j), ['*P', '*p', '*U', '*reply']);
  eq('resume: with the id watch gave', ids.user, listed);
}
{
  /* a site whose page names no user turns */
  const j = newJournal();
  confirm(j, 'u1', 'a1', false, 0);
  confirm(j, 'u2', 'a2', false, 0);
  eq('no user turns on the page: nothing new', sync(j, [a('a1'), a('a2')], false, 0, false), false);
  sync(j, [a('a1'), a('a2'), a('a3')], false, 0, false);
  eq('a reply made by a person is added', list(j), ['*u1', '*a1', '*u2', '*a2', 'a3']);
}
{
  /* the page shows a prompt otherwise than typed (rendered markdown) */
  const j = newJournal();
  confirm(j, '**bold** prompt', 'r', false, 0, 'bold prompt');
  eq('shown text matches too', sync(j, [u('bold prompt'), a('r')], false, 0), false);
}
{
  /* a prompt noted twice must not claim a person's identical turn later */
  const j = newJournal();
  typed(j, 'X');
  typed(j, 'X');
  sync(j, [u('X')], false, 0);
  typed(j, 'X');
  sync(j, [u('X'), a('x'), u('X')], false, 0);
  eq('a listed prompt is not noted again', list(j), ['*X', '*x', 'X']);
}
{
  const j = newJournal();
  confirm(j, 'one', '1', false, 0);
  sync(j, [u('changed'), a('2')], true, 0, true, true);
  eq('the first turn edited, a full reload: it replaces', [list(j), branch(j)[0].replaces != null], [['changed', '2'], true]);
  eq('cursor before the journal', since(j, 5), null);
}

const texts = j => branch(j).map(t => `${t.gap ? '|' : ''}${t.text}${t.backfill ? '<' : ''}`);
const page = s => [...s].map((c, i) => (c == c.toUpperCase() ? u(c) : a(c)));
const cache = (s, fromStart = false) => {
  const j = newJournal();
  sync(j, page(s), fromStart, 0);
  return j;
};
{
  const j = cache('AbCd');
  eq('one short turn is no overlap', placed(j, [u('C'), a('x')]), false);
  eq('two in a row are', placed(j, [u('C'), a('d'), u('E')]), true);
  eq('a window inside the cache', placed(j, page('bC')), true);
  eq('also of one turn, the next one still written', placed(j, page('b')), true);
  eq('a key and text are', placed(cache('A'), [{ ...u('A'), key: 3 }, a('z')]), true);
  eq('nothing in common', placed(j, page('XyZw')), false);
  sync(j, page('XyZw'), false, 0);
  eq('no overlap: added after a gap mark, nothing replaced', texts(j), ['A', 'b', 'C', 'd', '|X', 'y', 'Z', 'w']);

  const cursor = since(j, null).cursor;
  sync(j, page('CdEfXy'), false, 0);
  eq('a page that shows both sides closes the gap', texts(j), ['A', 'b', 'C', 'd', 'E<', 'f<', 'X', 'y', 'Z', 'w']);
  const late = since(j, +cursor.slice(2));
  eq('the filled turns come after the cursor, marked', late.data.map(t => [t.content[0].text, t.backfill]), [['E', true], ['f', true]]);
  eq('and the cursor moves past them', since(j, +late.cursor.slice(2)).data.length, 0);
}
{
  const j = cache('AbCd');
  sync(j, page('XyZw'), false, 0);
  sync(j, page('XyZw'), false, 0);
  eq('a page already added after a gap: nothing new', branch(j).length, 8);
  sync(j, page('dXy'), false, 0);
  eq('one short turn on a side closes nothing', texts(j)[4], '|X');
  sync(j, page('CdXy'), false, 0);
  eq('both sides touching: only the mark goes', texts(j), ['A', 'b', 'C', 'd', 'X', 'y', 'Z', 'w']);
}
{
  const j = cache('CdEf');
  sync(j, page('AbCd'), true, 0);
  eq('older turns of a page are put in front', [texts(j), j.fromStart], [['A<', 'b<', 'C', 'd', 'E', 'f'], true]);
}
{
  const j = cache('Ab');
  missing(j);
  confirm(j, 'P', 'p', false, 0);
  eq('a prompt typed on a page that did not join follows a gap', texts(j), ['A', 'b', '|P', 'p']);
}

console.log(failed ? `${failed} failed` : 'all passed');
if(failed) throw new Error('failed');
