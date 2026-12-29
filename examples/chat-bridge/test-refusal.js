/* test-refusal.js: a site's limit notice is found, the echo of the prompt
 * is not taken for one */
import { exit } from 'std';
import { Chat } from './chat.js';

let failed = 0;
const kind = (lines, prompt) => Chat.prototype.refusal.call({ site: { host: 'x' } }, { href: 'http://x/', lines }, new Set(), prompt, '/')?.kind ?? null;
const eq = (name, got, want) => {
  if(got === want) return;
  failed++;
  console.log(`FAIL ${name}: got ${got}, want ${want}`);
};

const prompt = 'output:\n2240:     ? `All models rate-limited after`';

eq('the page collapses the blanks of an echoed line', kind(['2240: ? `All models rate-limited after`'], prompt), null);
eq('a notice of the site', kind(['You have reached your daily message limit.'], prompt), 'rate_limit');

if(!failed) console.log('test-refusal: ok');
exit(failed ? 1 : 0);
