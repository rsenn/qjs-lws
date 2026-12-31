/* test-rename.js: a rename that failed is tried once more. Usage: qjsm test-rename.js */
import { exit } from 'std';
import { Chat } from './chat.js';

let failed = 0;
const eq = (name, got, want) => {
  if(JSON.stringify(got) === JSON.stringify(want)) return;
  failed++;
  console.log(`FAIL ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
};

/* renames with the answers `answers`, one a call */
const run = async (answers, site = { rename: true }) => {
  let calls = 0;
  const chat = { site, renameOnce: async () => answers[calls++] };
  const r = await Chat.prototype.rename.call(chat, 'name', { again: 1 });
  return [r.ok, calls];
};

await 0; /* qjsm ends silently with status 0 on a throw before the first await */

const no = { ok: false, why: 'the menu has no Rename item' };
eq('a rename that works runs once', await run([{ ok: true }]), [true, 1]);
eq('a failed one is tried again', await run([no, { ok: true }]), [true, 2]);
eq('only once more', await run([no, no]), [false, 2]);
eq('a site without rename is not tried again', await run([no], {}), [false, 1]);

if(!failed) console.log('test-rename: ok');
exit(failed ? 1 : 0);
