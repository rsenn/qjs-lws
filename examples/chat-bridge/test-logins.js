/* Unit tests of the per-login quota state. Usage: qjsm test-logins.js */
import { parseReset } from './chat.js';
import { block, blockOf, judge, list, loginId, seen } from './logins.js';

let failed = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) == JSON.stringify(want);
  if(!ok) failed++;
  console.log(ok ? `ok   ${name}` : `FAIL ${name}: ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
};

eq('an id is eight hex digits', /^[0-9a-f]{8}$/.test(loginId('user-1')), true);
eq('stable, and one per user', [loginId('user-1') == loginId('user-1'), loginId('user-1') == loginId('user-2')], [true, false]);

const s = {};
seen(s, 'q', { id: 'a', name: 'first' }, 1000);
block(s, 'q', 'a', { until: 9000, message: 'used up' }, 1000);
const cool = { until: 9000, kind: 'rate_limit', login: 'a' };
eq('the limited login keeps the cooldown', judge(s, 'q', 'a', cool, 2000), { block: { until: 9000, message: 'used up' } });
seen(s, 'q', { id: 'b', name: 'second' }, 2000);
eq('another login drops it', judge(s, 'q', 'b', cool, 2000), { drop: true });
eq('an unknown login changes nothing', judge(s, 'q', null, cool, 2000), null);
eq('a cooldown of no login stays', judge(s, 'q', 'b', { kind: 'rate_limit' }, 2000), null);
eq('a login wall stays', judge(s, 'q', 'b', { kind: 'login', login: 'a' }, 2000), null);
eq('switched back: blocked again', judge(s, 'q', 'a', null, 2000), { block: { until: 9000, message: 'used up' } });
eq('the block ends', blockOf(s, 'q', 'a', 9001), null);
eq('list', list(s, 'q', 2000), [
  { login: 'a', name: 'first', current: false, limited: true, reset_at: 9 },
  { login: 'b', name: 'second', current: true, limited: false, reset_at: null },
]);
eq('nothing known', list(s, 'other', 0), []);

const resets = parseReset("You've reached the limit for this model. Quota resets: Dec 31, 4:25 AM."),
  at = new Date(Date.now() + resets * 1000);
eq('a reset with a date', [at.getMonth(), at.getDate(), at.getHours(), Math.round(at.getMinutes() + at.getSeconds() / 60)], [11, 31, 4, 25]);
eq('a reset in hours', parseReset('try again in 3 hours'), 10800);

console.log(failed ? `${failed} failed` : 'all passed');
