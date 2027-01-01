/* test-latency.js: how fast chat.js types a prompt and passes the reply on */
import { Chat, sleep } from './chat.js';
import { atRest } from './scrollback.js';

let failed = 0;
const check = (what, ok, got) => (console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `: ${got}`}`), ok || failed++);

let reply = { count: 0, text: '', busy: false },
  changed = () => {},
  typed = 0,
  entered = 0;
const show = text => ((reply = { count: 1, text, busy: false }), changed(true));

const chat = new Chat({ input: 'textarea', reply: '.reply' }, {
  eval: e => (e.includes('MutationObserver') ? new Promise(r => (changed = r)) : Promise.resolve(true)),
  send: async (method, p) => {
    if(method == 'Input.insertText') typed = Date.now();
    if(method == 'Input.dispatchKeyEvent' && p.type == 'keyDown') (entered = Date.now()), show('first');
  },
}, { timeout: 10, idle: 0.5 });
Object.assign(chat, {
  waitInput: async () => {},
  limitNotice: async () => null,
  hasDraft: async () => false,
  inputText: async () => '',
  inputEmpty: async () => true,
  pageState: async () => ({ href: 'http://x/', lines: [] }),
  readReply: async () => reply,
});

const gen = chat.ask('hello');
await gen.next();
check('Enter follows the typing at once', entered - typed < 200, `${entered - typed} ms`);
check('the first text is passed on at once', Date.now() - entered < 250, `${Date.now() - entered} ms`);

const next = gen.next();
await sleep(150);
const t = Date.now();
show('first and more');
await next;
check('a change of the page wakes the reply loop', Date.now() - t < 150, `${Date.now() - t} ms`);
await gen.next();

const turns = [{ role: 'assistant', content: 'done' }];
const rest = (rec, last = turns, busy = false) => atRest({ readTurns: async () => last, readReply: async () => ({ busy }) }, rec);
const rec = { delivered: true, reply: 'done' };
check('a chat that ends in the delivered reply needs no wait', (await rest(rec)) == turns, 'waits');
check('an undelivered reply is waited for', !(await rest({ ...rec, delivered: false })), 'no wait');
check('a reply that differs is waited for', !(await rest(rec, [{ role: 'assistant', content: 'done and more' }])), 'no wait');
check('a turn without a reply is waited for', !(await rest(rec, [...turns, { role: 'user', content: 'done' }])), 'no wait');
check('a generating site is waited for', !(await rest(rec, turns, true)), 'no wait');

if(failed) throw new Error(`${failed} checks failed`);
