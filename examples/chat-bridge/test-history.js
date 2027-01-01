/* test-history.js: which requests the open chat continues (qjsm test-history.js) */
import { formatCall, heldPrefix, newTurn, planPrompt } from './history.js';

let fail = 0;
const t = (label, got, want) => {
  if(got !== want) {
    fail++;
    console.log('FAIL', label, got, '!=', want);
  } else console.log('ok  ', label);
};
const u = content => ({ role: 'user', content });
const a = content => ({ role: 'assistant', content });
const call = { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'grep', arguments: '{"pattern":"x"}' } }] };
const call2 = { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'grep', arguments: { pattern: 'x' } } }] };
const r = content => ({ role: 'tool', tool_call_id: 'c1', content });
const sys = { role: 'system', content: 'be brief' };

t('a user turn after a reply', heldPrefix([sys, u('a'), a('b')], [sys, u('a'), a('b'), u('c')]), 3);
t('a tool round: the tool result after the tool call', heldPrefix([sys, u('a'), call], [sys, u('a'), call, r('out')]), 3);
t('two tool results of one round', heldPrefix([u('a'), call], [u('a'), call, r('1'), r('2')]), 2);
t('a tool call whose arguments are an object is the same call', heldPrefix([u('a'), call], [u('a'), call2, r('out')]), 2);
t('a clipped old tool result still matches', heldPrefix([u('a'), call, r('long output'), a('ok')], [u('a'), call, r('clipped'), a('ok'), u('b')]), 4);
t('a tool round after an earlier one', heldPrefix([u('a'), call, r('1'), call], [u('a'), call, r('1'), call, r('2')]), 4);
t('the same request again holds nothing new', heldPrefix([u('a'), a('b')], [u('a'), a('b')]), -1);
t('an empty chat holds nothing', heldPrefix([], [u('a')]), -1);
t('another start is a new chat', heldPrefix([u('a'), a('b')], [u('z'), a('b'), u('c')]), -1);
t('an edited reply is a new chat', heldPrefix([u('a'), a('b')], [u('a'), a('B'), u('c')]), -1);
t('an assistant turn in the new part is a new chat', heldPrefix([u('a')], [u('a'), a('b'), u('c')]), -1);
t('another role at the same place is a new chat', heldPrefix([u('a'), a('b')], [u('a'), u('b'), u('c')]), -1);
t('formatCall json', formatCall('f', { a: 1 }), '```tool_call\n{"name":"f","arguments":{"a":1}}\n```');
t('formatCall xml', formatCall('f', { a: 'x\ny', b: [1] }, 'xml'), '<tool_call>\n<function=f>\n<parameter=a>\nx\ny\n</parameter>\n<parameter=b>\n[1]\n</parameter>\n</function>\n</tool_call>');

const turn = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }];
t('planPrompt, new chat', planPrompt(turn, { held: () => -1 }).fresh, true);
t('planPrompt, held chat', planPrompt(turn, { held: () => 2 }).sent.length, 1);
t('newTurn', newTurn(turn).sent.length, 1);
t('newTurn, no reply yet', newTurn([turn[0]]).expected, null);

if(fail) throw new Error(`test-history: ${fail} failed`);
console.log('test-history: ok');
