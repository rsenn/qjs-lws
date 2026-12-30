/* Unit tests of the items read. Usage: qjsm test-items.js */
import { itemsPage, mergeCopy } from './items.js';

await 0; /* qjsm ends silently with status 0 on a throw before the first await */

let failed = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) == JSON.stringify(want);
  if(!ok) failed++;
  console.log(ok ? `ok   ${name}` : `FAIL ${name}: ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
};
const turns = s => [...s].map((c, i) => ({ role: 'user', text: c }));
const text = l => (l ? l.map(t => t.text).join('') : null);
const merge = (a, b) => text(mergeCopy(turns(a), turns(b)));

eq('newer turns are added', merge('abcd', 'cdef'), 'abcdef');
eq('a window inside the copy', merge('abcd', 'bc'), 'abcd');
eq('the last turn of the copy gives way to the page', merge('abc', 'bCd'), 'abCd');
eq('an older turn differs', merge('abc', 'Xbc'), null);
eq('the last turn was cut in the copy', text(mergeCopy(turns('abx'), [...turns('bX'), ...turns('e')])), 'abXe');
eq('the page holds more than the copy', merge('cd', 'abcd'), 'abcd');
eq('nothing in common', merge('abc', 'xy'), null);
eq('a page that shows nothing', merge('abc', ''), 'abc');
eq('no copy', merge('', 'ab'), null);

const make = (t, i, complete) => ({ id: `m${i}`, role: t.role, content: [{ text: t.text }], ...(complete ? {} : { complete }) });
const copy = [...'abc'].map((c, i) => make({ role: 'user', text: c }, i, true));
const page = (window, more = {}) => Object.assign(turns(window), more);

async function run(query, over = {}, window = 'cd', more = {}) {
  const seen = { saved: null, asked: null };
  const r = await itemsPage(new URLSearchParams(query), {
    copy,
    full: true,
    url: 'u',
    make,
    save: items => (seen.saved = items.map(x => x.content[0].text).join('')),
    read: async (scroll, meets) => {
      seen.asked = { scroll, meets: meets(turns(window)) };
      return page(window, more);
    },
    ...over
  });
  return { ...seen, text: r.data?.map(x => x.content[0].text).join(''), warning: !!r.warning, r };
}

let x = await run('order=asc&scroll=0');
eq('scroll=0: the copy and the new turn', [x.text, x.saved, x.warning, x.asked.scroll], ['abcd', 'abcd', false, false]);
x = await run('order=asc&scroll=0', {}, 'xy');
eq('scroll=0, no overlap: the window, the copy kept', [x.text, x.saved, x.warning], ['xy', null, true]);
x = await run('order=asc');
eq('default: a full copy that meets the page needs no scroll back', x.asked, { scroll: null, meets: true });
x = await run('order=asc', { full: false });
eq('default: a partial copy is not enough', x.asked.meets, false);
x = await run('order=asc', { busy: true });
eq('a completion holds the chat: the copy, at once', [x.text, x.asked, x.warning], ['abc', null, true]);
x = await run('order=asc&scroll=1', {}, 'abcd', { all: true, generating: false });
eq('a full read replaces the copy', [x.text, x.saved, x.asked.scroll], ['abcd', 'abcd', true]);
eq('blocks and complete on every item', x.r.data.every(i => i.blocks.length == 1 && i.complete === true), true);
x = await run('after=nope');
eq('unknown after', x.r.missing, 'nope');

console.log(failed ? `${failed} failed` : 'all passed');
