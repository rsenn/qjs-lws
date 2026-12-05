/* test-context-usage.js: the numbers and the picture of /context usage (qjsm tests/test-context-usage.js) */
import { contextUsage, renderContextUsage } from '../lib/tui/context-usage.js';

let fail = 0;
const t = (label, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if(g !== w) {
    fail++;
    console.log('FAIL', label, g, '!=', w);
  } else console.log('ok  ', label);
};
const strip = s => s.replace(/\x1b\[[0-9;]*m/g, '');
const x = n => 'x'.repeat(n);

const messages = [
  { role: 'system', content: x(3500) },
  { role: 'user', content: x(700) },
  { role: 'user', content: x(350) },
  { role: 'assistant', content: x(350), toolCalls: [{ name: 'read_file' }] },
  { role: 'tool', content: x(3500) },
];
const u = contextUsage({ messages, baseMessageCount: 2, tools: [{ name: 'a' }], window: 10000, compactAt: 80 });
const by = Object.fromEntries(u.rows.map(r => [r.key, r.tokens]));

t('system prompt', by.system, 1000);
t('scan is a base message that is not the first system one', by.scan, 200);
t('user turns', by.user, 100);
t('assistant counts its tool calls', by.assistant > 100, true);
t('tool results', by.results, 1000);
t('tool schemas are measured', by.tools > 0, true);
t('buffer is the part above compactAt', by.buffer, 2000);
t('free = window - used - buffer', by.free, 10000 - u.total - 2000);
t('the grid has 100 cells', u.rows.reduce((n, r) => n + r.cells, 0), 100);
t('a tiny category keeps one cell', u.rows.every(r => r.cells >= 1), true);

const none = contextUsage({ messages: [{ role: 'user', content: 'hi' }], baseMessageCount: 0 });
t('no window: no free space, no buffer', none.rows.map(r => r.key), ['user']);

const wide = strip(renderContextUsage(u, { cols: 100, lastPrompt: 2300 }));
t('wide: grid and table share lines', /⛁.*system prompt: 1\.0k tokens/.test(wide), true);
t('wide: last reply line', wide.includes('last reply: 2.3k prompt tokens'), true);
t('narrow: grid first, table after', strip(renderContextUsage(u, { cols: 40 })).split('\n')[10], '');
t('no window: table only, no grid', strip(renderContextUsage(none, { cols: 100 })).split('\n').length < 10, true);

if(fail) throw new Error(`test-context-usage: ${fail} failed`);
console.log('test-context-usage: ok');
