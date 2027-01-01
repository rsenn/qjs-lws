/** the site table, the $CHAT_BRIDGE_SITES merge and the model names: qjsm test-sites.js */
import { exit, setenv, open } from 'std';
import { remove } from 'os';

let failed = 0;
const eq = (got, want, what) => {
  if(got !== want) {
    failed++;
    console.log(`FAIL ${what}: ${got} != ${want}`);
  }
};

const file = `/tmp/test-sites-${Date.now()}.json`;
const f = open(file, 'w');
f.puts(JSON.stringify({ mine: { host: 'mine.test', pick: true }, plain: { host: 'plain.test' }, gone: { host: 'gone.test', skip: 'dead' } }));
f.close();
setenv('CHAT_BRIDGE_SITES', file);
const { SITES, ACTIVE, resolveModel } = await import('./sites.js');
remove(file);

eq('deepseek' in ACTIVE, true, 'a built-in site stays');
eq('mine' in ACTIVE, true, 'an extra site is merged in');
eq('gone' in SITES && !('gone' in ACTIVE), true, 'a skipped site is not active');
eq(resolveModel('mine').pick, null, 'a site alone has no pick');
eq(resolveModel('mine/a/b').pick, 'a/b', 'split at the first slash');
eq(resolveModel('plain/x').error?.code, 'model_selection_unsupported', 'a site without a menu');
eq(resolveModel('gone').error?.status, 404, 'a skipped site is unknown');

/* the built-in grok and chatgpt entries */
eq(resolveModel('grok').site, 'grok', 'grok is a model');
eq(ACTIVE.grok.auto, false, 'grok stays out of auto routing');
eq(ACTIVE.grok.user.includes('data-bubble-text'), true, 'grok: the prompt without its "You" heading');
for(const n of ['grok', 'chatgpt']) eq(!!ACTIVE[n].busy, true, `${n}: a running reply is seen`);

console.log(failed ? `${failed} failed` : 'test-sites: ok');
exit(failed ? 1 : 0);
