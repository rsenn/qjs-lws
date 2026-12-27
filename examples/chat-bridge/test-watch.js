/* Unit tests of the watch journal. Usage: qjsm test-watch.js */
import { branch, confirm, newJournal, since, sync, typed } from './watch.js';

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
  sync(j, [u('changed'), a('2')], true, 0);
  eq('the first turn edited: it replaces', [list(j), branch(j)[0].replaces != null], [['changed', '2'], true]);
  eq('cursor before the journal', since(j, 5), null);
}

console.log(failed ? `${failed} failed` : 'all passed');
if(failed) throw new Error('failed');
