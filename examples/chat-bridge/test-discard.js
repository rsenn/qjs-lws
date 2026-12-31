/* test-discard.js: a send that fails leaves the prompt box as it found it (qjsm test-discard.js) */
import assert from 'assert';
import { Chat } from './chat.js';

await 0; /* qjsm ends silently with status 0 on a throw before the first await */

/* a tab whose prompt box never gets the focus. `person` = text typed by someone else after ours */
async function run(person) {
  const chat = new Chat({ host: 'h', input: 'textarea', attached: { card: 'c', busy: 'b', remove: 'r' } }, null, {});
  const page = { text: '', cards: 0 };
  let evals = 0;
  Object.assign(chat, {
    waitInput: async () => {},
    limitNotice: async () => null,
    hasDraft: async () => false,
    attach: async files => void (page.cards += files.length),
    cards: async () => page.cards,
    removeCards: async had => void (page.cards = had),
    readReply: async () => ({ count: 0, text: '' }),
    lastUser: async () => ({ count: 0, text: '' }),
    pageState: async () => ({ lines: [] }),
    inputText: async () => page.text,
    clearInput: async () => void (page.text = ''),
  });
  chat.cdp = {
    /* 1: looked at and focused, 2: the focus check before Enter */
    eval: async () => ++evals == 1 || ((page.text = person ?? page.text), false),
    send: async (method, { text }) => void (page.text = text),
  };
  await assert.rejects(async () => {
    for await(const _ of chat.ask('hello', { files: [{}] }));
  }, /focus/);
  return page;
}

assert.deepEqual(await run(), { text: '', cards: 0 });
assert.deepEqual(await run('mine'), { text: 'mine', cards: 0 });
console.log('ok');
