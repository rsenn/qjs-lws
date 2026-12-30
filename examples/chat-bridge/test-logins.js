/* Unit tests of the per-login quota state. Usage: qjsm test-logins.js */
import { parseReset } from './chat.js';
import { Logins, block, blockOf, judge, list, loginId, pick, seen } from './logins.js';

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
  { login: 'a', name: 'first', profile: null, current: false, limited: true, reset_at: 9 },
  { login: 'b', name: 'second', profile: null, current: true, limited: false, reset_at: null },
]);
eq('nothing known', list(s, 'other', 0), []);

const until = m => p => m[p] ?? 0;
eq('a free profile is kept', pick(['1', '2'], '1', until({})), '1');
eq('a used up one is left, in the given order', pick(['1', '2', '3'], '3', until({ 3: 5 })), '1');
eq('signed out is passed over', pick(['1', '2', '3'], '1', until({ 1: 5, 2: Infinity })), '3');
eq('all used up: the one that frees first', pick(['1', '2', '3'], '1', until({ 1: 9, 2: 7, 3: 8 })), '2');

const logins = new Logins({ data: { logins: { q: { current: 'a', profile: '1', profiles: { 1: 'a', 2: 'b' }, seen: { a: { block: { until: 50 } }, b: { block: null } } } } } }, { sites: { q: { login: '1' }, plain: {} }, clock: () => 10 });
eq('when a profile is free again', [logins.until('q', '1'), logins.until('q', '2'), logins.until('q', 'new')], [50, 0, 0]);
eq('another profile has quota', [logins.spare('q', ['1', '2'], '1'), logins.spare('q', ['1'], '1'), logins.spare('plain', ['1', '2'], '1')], [true, false, true]);

const resets = parseReset("You've reached the limit for this model. Quota resets: Dec 31, 4:25 AM."),
  at = new Date(Date.now() + resets * 1000);
eq('a reset with a date', [at.getMonth(), at.getDate(), at.getHours(), Math.round(at.getMinutes() + at.getSeconds() / 60)], [11, 31, 4, 25]);
eq('a reset in hours', parseReset('try again in 3 hours'), 10800);

console.log(failed ? `${failed} failed` : 'all passed');
