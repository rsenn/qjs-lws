/* Unit tests of the items read. Usage: qjsm test-items.js */
import { itemsPage } from './items.js';

await 0; /* qjsm ends silently with status 0 on a throw before the first await */

let failed = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) == JSON.stringify(want);
  if(!ok) failed++;
  console.log(ok ? `ok   ${name}` : `FAIL ${name}: ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
};
const turns = [...'abc'].map((text, i) => ({ id: `t${i}`, role: 'user', text, ...(i == 1 ? { gap: true } : {}) }));

async function run(query, over = {}, result = {}) {
  let asked = 'not read';
  const r = await itemsPage(new URLSearchParams(query), {
    cache: () => ({ turns, fromStart: false }),
    url: 'u',
    read: async scroll => ((asked = scroll), result),
    ...over
  });
  return { r, asked, text: r.data?.map(x => x.content[0].text).join('') };
}

let x = await run('order=asc');
eq('the cache, after a look at the page', [x.text, x.asked, x.r.warning], ['abc', null, undefined]);
eq('how far it reaches', [x.r.reaches_start, x.r.gaps, x.r.data[1].gap_before, x.r.data[0].id], [false, 1, true, 't0']);
eq('blocks on every item', x.r.data.every(i => i.blocks.length == 1), true);
x = await run('');
eq('newest first', x.text, 'cba');
x = await run('order=asc&scroll=0', {}, { behind: true });
eq('scroll=0, not joined: the cache with a warning', [x.text, x.asked, !!x.r.warning], ['abc', false, true]);
x = await run('order=asc&scroll=1', {}, { incomplete: true });
eq('a reload that did not get all', [x.asked, !!x.r.warning], [true, true]);
x = await run('order=asc', {}, { growing: { role: 'assistant', text: 'd' } });
eq('a turn still written is shown, not complete', [x.text, x.r.data[3].complete], ['abcd', false]);
x = await run('order=asc', { busy: true });
eq('a completion holds the chat: the cache, at once', [x.text, x.asked, !!x.r.warning], ['abc', 'not read', true]);
x = await run('order=asc&after=t0');
eq('the next page: no new look', [x.text, x.asked], ['bc', 'not read']);
x = await run('after=nope');
eq('unknown after', x.r.missing, 'nope');

console.log(failed ? `${failed} failed` : 'all passed');
if(failed) throw new Error('failed');
