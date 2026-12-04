/* test-provider-blocks: a model whose every provider is rate_limited is blocked although the gateway lists it usable */
import { applyProviderBlocks } from '../lib/gateway/provider-blocks.js';

const check = (what, ok) => {
  if(!ok) throw new Error(`test-provider-blocks: ${what}`);
};
const now = Date.now();
const entry = (platforms, blocked = false) => ({ blocked, status: blocked ? 'exhausted' : 'ready', until: null, approx: false, kinds: [], blocks: [], platforms });
const end = new Date(now + 600e3).toISOString();

const m = new Map([['one', entry(['a'])], ['mixed', entry(['a', 'b'])], ['both', entry(['a', 'c'])], ['ok', entry(['b'])], ['unlisted', entry(['zz'])], ['already', entry(['a'], true)], ['none', entry([])]]);
const providers = [
  { platform: 'a', status: 'rate_limited', resume_at: end, last_error: '429 slow down' },
  { platform: 'b', status: 'healthy' },
  { platform: 'c', status: 'rate_limited', resume_at: new Date(now + 60e3).toISOString() },
];
const n = applyProviderBlocks(m, providers, now);

check('count', n === 2);
check('a one-provider model is blocked', m.get('one').blocked && m.get('one').kinds[0] === 'provider' && m.get('one').until === Date.parse(end));
check('the detail carries the error', /429 slow down/.test(m.get('one').blocks[0].detail));
check('one healthy route keeps the model open', !m.get('mixed').blocked);
check('all routes limited: the earliest resume', m.get('both').blocked && m.get('both').until === now + 60e3);
check('a healthy provider is untouched', !m.get('ok').blocked);
check('an unlisted provider counts as usable', !m.get('unlisted').blocked);
check('the gateway verdict wins', m.get('already').kinds.length === 0 && m.get('already').until === null);
check('no platforms, no block', !m.get('none').blocked);

const past = new Map([['x', entry(['a'])]]);
check('an expired resume_at blocks nothing', applyProviderBlocks(past, [{ platform: 'a', status: 'rate_limited', resume_at: new Date(now - 1000).toISOString() }], now) === 0);
const noEnd = new Map([['x', entry(['a'])]]);
applyProviderBlocks(noEnd, [{ platform: 'a', status: 'rate_limited' }], now);
check('no resume_at: blocked without an end', noEnd.get('x').blocked && noEnd.get('x').until === null);
check('no providers answer: nothing', applyProviderBlocks(new Map([['x', entry(['a'])]]), null, now) === 0);
