/* Unit tests of the block parser. Usage: qjsm test-blocks.js */
import { blocksOf, limiter, replyCut, withBlocks } from './blocks.js';

let failed = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) == JSON.stringify(want);
  if(!ok) failed++;
  console.log(ok ? `ok   ${name}` : `FAIL ${name}: ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
};
const t = text => ({ type: 'text', lang: '', text, closed: true }),
  c = (lang, text, closed = true) => ({ type: 'code', lang, text, closed });
const F = '```';

eq('nothing', blocksOf(''), []);
eq('text only', blocksOf('a\nb'), [t('a\nb')]);
eq('text, code, text', blocksOf(`WRITE_FILE: x.js\n${F}javascript\nlet a;\n\n${F}\nEND_FILE`), [t('WRITE_FILE: x.js'), c('javascript', 'let a;\n'), t('END_FILE')]);
eq('two blocks, blank between', blocksOf(`${F}\na\n${F}\n\n${F}diff\nb\n${F}`), [c('', 'a'), c('diff', 'b')]);
eq('never closed', blocksOf(`x\n${F}js\ny`), [t('x'), c('js', 'y', false)]);
eq('a longer fence holds a shorter one', blocksOf(`\`${F}md\n${F}\na\n${F}\n\`${F}`), [c('md', `${F}\na\n${F}`)]);
eq('tildes do not close backticks', blocksOf(`${F}\n~~~\n${F}`), [c('', '~~~')]);
eq('inline code is text', blocksOf(`${F}a${F} is inline`), [t(`${F}a${F} is inline`)]);

const item = (extra = {}) => ({ id: 'm', content: [{ type: 'output_text', text: 'hi' }], ...extra });
eq('item: blocks and complete', withBlocks(item()), { ...item(), blocks: [t('hi')], complete: true });
eq('item: a cut one', withBlocks(item({ complete: false })).complete, false);

eq('a reply cut by the timeout', replyCut(false, null), true);
eq('one the client limited', replyCut(false, 'length'), false);
eq('a whole one', replyCut(true, null), false);
eq('stop string', limiter({ stop: 'END' })('abENDcd'), { text: 'ab', finish: 'stop' });
eq('max_tokens', limiter({ max_tokens: 1 })('abcdefgh'), { text: 'abcd', finish: 'length' });

console.log(failed ? `${failed} failed` : 'all passed');
