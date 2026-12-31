/* test-suspended.js: a page with no prompt box that says why (qjsm test-suspended.js) */
import assert from 'assert';
import { Chat } from './chat.js';
import { SUSPENDED } from './limits.js';
import { failure } from './errors.js';

await 0; /* qjsm ends silently with status 0 on a throw before the first await */

/* the page-side expression, run here against a page of `text` */
const look = text => new Function('document', `return ${SUSPENDED}`)({ body: { innerText: text } });
assert.equal(look('Hi\nYour account is suspended until 2026-12-31 15:38.\nHelp'), 'Your account is suspended until 2026-12-31 15:38.');
assert.equal(look('Dein Konto wurde gesperrt'), 'Dein Konto wurde gesperrt');
assert.equal(look('How can I help you today?'), '');

async function waitInput(text) {
  const chat = new Chat({ host: 'h', input: 'textarea' }, { eval: async js => (js == SUSPENDED ? look(text) : false) }, {});
  chat.pageState = async () => ({ lines: [] });
  return chat.waitInput(10).catch(e => failure(e).body.error.code);
}

assert.equal(await waitInput('Account banned'), 'account_suspended');
assert.equal(await waitInput('nothing'), 'page_changed');
console.log('ok');
