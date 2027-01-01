/* test-draft.js: a person's text is set aside for a send and put back (qjsm test-draft.js) */
import assert from 'assert';
import { boxText, takeDraft, putBack } from './draft.js';

await 0; /* qjsm ends silently with status 0 on a throw before the first await */

const T = data => ({ nodeType: 3, data });
const E = (nodeName, ...childNodes) => {
  childNodes.forEach((c, i) => (c.nextSibling = childNodes[i + 1] ?? null));
  return { nodeType: 1, nodeName, childNodes };
};

assert.equal(boxText({ value: ' a\n\nb ' }), ' a\n\nb ');
assert.equal(boxText(E('DIV', E('P', T('a')), E('P', E('BR')), E('P', T('b')))), 'a\n\nb');
assert.equal(boxText(E('DIV', E('P', T('a'), E('BR'), T('b')))), 'a\nb');
assert.equal(boxText(E('DIV', T('a'), E('DIV', T('b')), E('DIV', E('SPAN', T('c'))))), 'a\nb\nc');

/* a chat whose box is a string */
function fake(text, { cards = 0, typing = false, stuck = false } = {}) {
  const chat = {
    site: { input: 'textarea', attached: cards ? {} : undefined },
    box: text,
    draft: null,
    cards: async () => cards,
    inputEmpty: async () => !chat.box.trim(),
    clearInput: async () => void (stuck || (chat.box = '')),
  };
  chat.cdp = {
    eval: async js => (js.endsWith('focus()') ? null : typing ? (chat.box += 'x') : chat.box),
    send: async (method, { text }) => void (chat.box += text),
  };
  return chat;
}

const removed = [];
const take = c => takeDraft(c, { still: 1, store: () => 'F' });
const back = c => putBack(c, { tries: 2, wait: 1, remove: f => removed.push(f) });

let c = fake('mine\n\nsecond');
await take(c);
assert.deepEqual([c.box, c.draft], ['', { text: 'mine\n\nsecond', file: 'F' }]);
await back(c);
assert.deepEqual([c.box, c.draft, removed.splice(0)], ['mine\n\nsecond', null, ['F']]);

/* typed again meanwhile: not overwritten, the file stays */
c = fake('mine');
await take(c);
c.box = 'new words';
await back(c);
assert.deepEqual([c.box, c.draft, removed], ['new words', null, []]);

for(const opts of [{ typing: true }, { cards: 1 }, { stuck: true }]) {
  c = fake('mine', opts);
  await assert.rejects(() => take(c), /did not type/);
  assert.ok(c.box.startsWith('mine'));
  assert.equal(c.draft, null);
}
console.log('ok');
