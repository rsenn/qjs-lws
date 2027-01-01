/** the chat store and the clock: qjsm test-store.js */
import { exit, setenv, open } from 'std';
import { mkdir, remove } from 'os';
import { now, unixNow, setClock } from './clock.js';

let failed = 0;
const eq = (got, want, what) => {
  if(got !== want) {
    failed++;
    console.log(`FAIL ${what}: ${got} != ${want}`);
  }
};

const dir = `/tmp/test-store-${Date.now()}`;
mkdir(dir, 0o700);
setenv('HOME', dir);
const { hash, recordId, convId, sameChat, loadChats, upsert } = await import('./store.js');

eq(loadChats().length, 0, 'no file yet');
const url = 'https://chat.deepseek.com/a/chat/s/0123456789abcdef';
const rec = upsert(() => false, { title: 't' }, { site: 'deepseek', url });
eq(rec.conv, convId({ url }), 'the conversation id comes from the address');
eq(loadChats().filter(sameChat('deepseek', url)).length, 1, 'saved and found by its address');
eq(hash('a').length, 16, '16 hex digits');
eq(recordId({ url }), `cb-${hash(url).slice(0, 6)}`, 'a record without an id');

const f = open(`${dir}/clock`, 'w');
f.puts('100');
f.close();
setClock(`${dir}/clock`);
eq(now(), 100000, '--clock gives the time');
eq(unixNow(), 100, 'in seconds');
setClock(null);
eq(now() > 1e12, true, 'the real clock without it');
remove(`${dir}/clock`);

const { addItems, loadItems } = await import('./items.js');
const { withJournal } = await import('./watch.js');
eq(loadItems('c1').length, 0, 'no items yet');
addItems('c1', [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }], false);
eq(loadItems('c1').map(i => i.role).join(), 'user,assistant', 'items saved');
eq(loadItems('c1')[1].complete, false, 'a cut reply');
eq(withJournal('c1', j => ({ save: false, value: typeof j })), 'object', 'a new journal');

console.log(failed ? `${failed} failed` : 'test-store: ok');
exit(failed ? 1 : 0);
