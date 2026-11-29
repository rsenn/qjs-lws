/* test-continuation.js: what a request that continues a cut reply carries, and when a cut connection is asked again */
import { CONTINUE_PROMPT, isCutConnection, shouldAskAgain, withContinuation } from '../lib/failover/continuation.js';

const check = (what, ok) => {
  if(!ok) throw new Error(`test-continuation: ${what}`);
};

const history = [{ role: 'user', content: 'write a poem' }];
let sent = withContinuation(history, 'Roses are');
check('the partial and the prompt are appended', sent.length === 3 && sent[1].role === 'assistant' && sent[1].content === 'Roses are' && sent[2].role === 'user' && sent[2].content === CONTINUE_PROMPT);
check('the history is not changed', history.length === 1);
check('no partial: the same messages', withContinuation(history, '') === history && withContinuation(history, undefined) === history);

const cut = new Error('dropped after 18000 ms, 347000 bytes received');
check('a mid-body drop is a cut connection', isCutConnection(cut));
check('a drop before the response is not (fetch retries that itself)', !isCutConnection(new Error('dropped')) && !isCutConnection(null));
check('asked again once', shouldAskAgain(cut, { asked: false, spent: 0, budget: 0 }) && !shouldAskAgain(cut, { asked: true, spent: 0, budget: 0 }));
check('not past the budget', !shouldAskAgain(cut, { asked: false, spent: 1000, budget: 1000 }) && shouldAskAgain(cut, { asked: false, spent: 999, budget: 1000 }));
check('other errors are not', !shouldAskAgain(new Error('OpenAI HTTP 429'), { asked: false, spent: 0, budget: 0 }));

console.log('test-continuation: ok');
