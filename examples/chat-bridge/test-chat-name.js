/* test-chat-name.js: the designator helpers (qjsm test-chat-name.js) */
import { accountOf, chatId, idIn, inAccount, newId, titleFor } from './chat-name.js';

let fail = 0;
const t = (label, got, want) => {
  if(got !== want) {
    fail++;
    console.log('FAIL', label, JSON.stringify(got), '!=', JSON.stringify(want));
  } else console.log('ok  ', label);
};

t('qwen', chatId('https://chat.qwen.ai/c/34efc63f-51a1-4595-bcb8-e45c41934303'), '34efc63f-51a1-4595-bcb8-e45c41934303');
t('kimi, query dropped', chatId('https://www.kimi.ai/chat/1a1f667f-9c62-8212-8000-09447558846c?chat_enter_method=history'), '1a1f667f-9c62-8212-8000-09447558846c');
t('deepseek', chatId('https://chat.deepseek.com/a/chat/s/0f1e2d3c-aaaa-bbbb-cccc-123456789012'), '0f1e2d3c-aaaa-bbbb-cccc-123456789012');
t('a home page has no chat id', chatId('https://chat.deepseek.com/'), null);
t('a short segment is not an id', chatId('https://www.kimi.ai/chat/'), null);
t('not a URL', chatId('nonsense'), null);

let n = 0;
t('newId shape', newId(() => (n++ % 16) / 16), 'cb-012345');
t('newId always matches idIn', /^cb-[0-9a-f]{6}$/.test(newId()) && idIn(newId()) !== null, true);

t('title with a session', titleFor('cb-a3f9d2', 'qjs-lws'), 'qjs-lws');
t('title without a session', titleFor('cb-a3f9d2'), 'cb-a3f9d2');
t('a long session is cut at 60', titleFor('cb-a3f9d2', 'x'.repeat(90)), 'x'.repeat(60));
t('blanks in a session are folded', titleFor('cb-a3f9d2', ' a\n  b '), 'a b');

t('idIn finds the designator in a sidebar text', idIn('  cb-a3f9d2 qjs-lws  '), 'cb-a3f9d2');
t('idIn: none', idIn('Compact Tool Call Display'), null);
t('idIn: not inside a word', idIn('xcb-a3f9d2'), null);

const app = 'https://gemini.google.com/app';
t('account of the first login', accountOf(`${app}/b7dd1e3c745f3128`), 0);
t('account of /u/1', accountOf('https://gemini.google.com/u/1/app/7e3f43ce73dd9cde?pageId=none'), 1);
t('home of the first login', inAccount(app, 0), app);
t('home of the second', inAccount(app, 1), 'https://gemini.google.com/u/1/app');
t('a home already under /u/N is replaced', inAccount('https://gemini.google.com/u/2/app', 1), 'https://gemini.google.com/u/1/app');
t('the chat id under /u/1', chatId('https://gemini.google.com/u/1/app/7e3f43ce73dd9cde?pageId=none'), '7e3f43ce73dd9cde');

if(fail) throw new Error(`test-chat-name: ${fail} failed`);
console.log('test-chat-name: ok');
