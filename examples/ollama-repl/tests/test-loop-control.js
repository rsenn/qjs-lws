/* test-loop-control.js: when the nudge fires and when the tool loop stops for lack of news */
import { createCoverage, createProgress, hadToolError, isQuestion, shouldNudge, shouldRetryItem, stopLine, wantsChange } from '../lib/agent/loop-control.js';

const check = (what, ok) => {
  if(!ok) throw new Error(`test-loop-control: ${what}`);
};

for(const q of ['how do I update the config?', 'Why does fix() return null?', 'what does rename do', 'is it safe to delete the cache?', 'should I add a test?'])
  check(`question: ${q}`, isQuestion(q) && !wantsChange(q));

for(const o of ['add a test for foo()', 'can you add a test?', 'could you fix the build?', 'please update the docs', 'Why does X fail? Fix it.', 'refactor repl.js\nhow it is split is up to you'])
  check(`order: ${o}`, !isQuestion(o) && wantsChange(o));

check('report only is no change', !wantsChange('fix nothing, just investigate the crash'));
check('empty is no question', !isQuestion(''));

const base = { request: 'add a test', reply: 'Here is the file:\n```js\nx\n```', nudges: 0, max: 2, wrote: false, final: false, mode: 'default' };
check('nudge: order, prose, nothing written', shouldNudge(base));
check('no nudge for a question', !shouldNudge({ ...base, request: 'how do I add a test?' }));
check('no nudge after a clarifying question', !shouldNudge({ ...base, reply: 'Which file do you mean?' }));
check('no nudge after a write, in plan mode, on the final round, past the limit', !shouldNudge({ ...base, wrote: true }) && !shouldNudge({ ...base, mode: 'plan' }) && !shouldNudge({ ...base, final: true }) && !shouldNudge({ ...base, nudges: 2 }));

const read = n => Array.from({ length: n }, (_, i) => `line ${i}`).join('\n');
let p = createProgress({ limit: 3 });
p.result(read(10));
check('first read is news', !p.endRound() && p.staleRounds === 0);
p.result(read(10));
check('the same lines again are stale', p.endRound() && p.staleRounds === 1 && !p.stalled());
p.result(`${read(9)}\nline new`);
check('9 of 10 known: under 20% new, stale', p.endRound() && p.staleRounds === 2);
p.result(`${read(5)}\n${Array.from({ length: 5 }, (_, i) => `fresh ${i}`).join('\n')}`);
check('50% new resets the count', !p.endRound() && p.staleRounds === 0);

p = createProgress({ limit: 2 });
p.result('x');
p.endRound();
p.result('(cached result from earlier read_file call): x', { repeat: true });
p.result('y', { repeat: true });
check('a repeat is no news even with unseen text', p.endRound() && p.staleRounds === 1);
p.result('z', { write: true });
check('a write is progress and resets', !p.endRound() && p.staleRounds === 0);

p = createProgress({ limit: 2 });
p.result('');
check('the first empty result is news', !p.endRound());
p.result('');
p.endRound();
p.result('');
p.endRound();
check('stalled after limit stale rounds in a row', p.stalled());
check('limit 0 never stops', (() => { const q = createProgress({ limit: 0 }); for(let i = 0; i < 10; i++) { q.result('a'); q.endRound(); } return !q.stalled(); })());

const item = tool => [{ role: 'system', content: 's' }, { role: 'user', content: 'Add a comment to foo.\n\nItem: foo' }, ...(tool ? [{ role: 'tool', content: tool }] : [])];
check('an error result is a tool error', hadToolError(item('error: no such file')) && !hadToolError(item('(declined by the user - nothing was changed)')) && !hadToolError(item('ok')) && !hadToolError(item()));
check('retry after a tool error with nothing written', shouldRetryItem({ stopped: false, wrote: false, messages: item('error: old_string not found') }));
check('no retry without an error', !shouldRetryItem({ stopped: false, wrote: false, messages: item('ok') }));
check('no retry after a write or a stop', !shouldRetryItem({ stopped: false, wrote: true, messages: item('error: x') }) && !shouldRetryItem({ stopped: true, wrote: false, messages: item('error: x') }));

const stop = o => stopLine({ round: 3, maxRounds: 40, repeatRounds: 0, maxRepeat: 2, staleRounds: 0, stalled: false, ...o });
check('no stop line while the loop runs', stop({}) === '');
check('round limit, with the hint to raise it', stop({ round: 39 }) === 'stopped: round limit (40) reached - tools withdrawn, the model answers from what it has; say "continue" to go on, or raise --max-rounds');
check('repeats', stop({ repeatRounds: 2 }).startsWith('stopped: the same calls repeated for 2 rounds') && !stop({ repeatRounds: 2 }).includes('--max-rounds'));
check('stale', stop({ stalled: true, staleRounds: 4 }).startsWith('stopped: no new information for 4 rounds') && !stop({ stalled: true, staleRounds: 4 }).includes('--max-rounds'));
check('repeats win over stale and round limit', stop({ round: 39, repeatRounds: 2, stalled: true, staleRounds: 4 }).includes('repeated'));

const file = n => Array.from({ length: n }, (_, i) => `l${i + 1}`).join('\n');
let c = createCoverage();
c.add({ path: 'a.c' }, file(100));
check('a range inside a whole read is covered', c.covers({ path: 'a.c', start: 40, end: 80 }) && c.covers({ path: './a.c', start: 1, end: 100 }) && c.covers({ path: 'a.c', start: 90 }) && c.covers({ path: 'a.c', end: 5 }));
check('a range past the end is clamped to the file', c.covers({ path: 'a.c', start: 90, end: 500 }));
check('a whole read is never a fuzzy repeat, another path is not covered', !c.covers({ path: 'a.c' }) && !c.covers({ path: 'b.c', start: 1, end: 5 }));
c = createCoverage();
c.add({ path: 'a.c', start: 10, end: 50 }, `(lines 10-50 of 200)\n${file(41)}`);
check('inside a range', c.covers({ path: 'a.c', start: 20, end: 30 }));
check('a partial overlap and a read to the end are not covered', !c.covers({ path: 'a.c', start: 40, end: 90 }) && !c.covers({ path: 'a.c', start: 20 }) && !c.covers({ path: 'a.c', start: 5, end: 20 }));
c = createCoverage();
c.add({ path: 'a.c' }, `${file(50)}\n... (truncated at 20000 bytes of 90000 - read the rest with start/end line numbers)`);
check('a truncated read covers its kept lines only', c.covers({ path: 'a.c', start: 5, end: 40 }) && !c.covers({ path: 'a.c', start: 5 }) && !c.covers({ path: 'a.c', start: 5, end: 80 }));
c = createCoverage();
c.add({ path: 'a.c' }, '(not found: a.c - check the path with list_directory)');
c.add({ path: 'b.c' }, 'error: x');
check('no file text, no coverage', !c.covers({ path: 'a.c', start: 1, end: 2 }) && !c.covers({ path: 'b.c', start: 1, end: 2 }));
c = createCoverage();
c.add({ path: 'a.c' }, file(10));
c.clear();
check('a write forgets the reads', !c.covers({ path: 'a.c', start: 1, end: 2 }));

console.log('test-loop-control: ok');
