/* test-image-quota: parsing the meters' reset times, what a job costs, retry-after and the quota route */
import { exit, getenv } from 'std';
import { mkdir, readdir, remove } from 'os';
import { addJob, addReading, parseResetAt, perImage, quotaMeter, quotaView, retryAfter } from './image-quota.js';
import { imageApi } from './images-api.js';
import { SiteRefusal } from './errors.js';
import { imagesCommand, parseImages } from './image-cli.js';
import { Logins } from './logins.js';

await 0; /* qjsm ends silently with status 0 on a throw before the first await */

let failed = 0;
const check = (name, ok) => ok || (failed++, console.log('FAIL', name));

const now = new Date(2026, 11, 30, 8, 33).getTime(),
  local = (...a) => new Date(...a).getTime() / 1000;

check('time today', parseResetAt('Resets at 8:52 AM', now) == local(2026, 11, 30, 8, 52));
check('time tomorrow', parseResetAt('Resets at 3:27 AM', now) == local(2026, 11, 31, 3, 27));
check('date', parseResetAt('Resets Dec 30 at 6:52 PM', now) == local(2026, 11, 30, 18, 52));
check('date next year', parseResetAt('Resets Jan 2 at 6:52 PM', now) == local(2027, 0, 2, 18, 52));
check('24h', parseResetAt('Resets at 20:05', now) == local(2026, 11, 30, 20, 5));
check('just passing', parseResetAt('Resets at 8:33 AM', now + 30000) == local(2026, 11, 30, 8, 33));
check('no time', parseResetAt('Resets soon', now) === null && parseResetAt(null, now) === null);

const reading = (current, weekly, resetAt = 100) => ({ at: 1, current: { used: current, resetAt }, weekly: { used: weekly, resetAt: 1000 } });
let s = { reading: null, resets: { current: [], weekly: [] }, jobs: [] };
s = addReading(addReading(addReading(s, reading(1, 1)), reading(2, 2)), reading(3, 3, 200));
check('resets once each', s.resets.current.join() == '100,200' && s.resets.weekly.join() == '1000');
s = addJob(s, 'generate', reading(10, 5), reading(14, 6));
s = addJob(s, 'edit', reading(14, 6), reading(20, 6));
s = addJob(s, 'generate', reading(90, 6), reading(3, 7, 200));
check('cost', perImage(s).current == 5 && perImage(s).weekly == 1 && s.jobs[2].current === null);
check('images left', quotaView({ ...s, reading: reading(80, 47) }).images_left == 4);
check('retry current', retryAfter(reading(100, 50), 40000) == 60);
check('retry weekly', retryAfter(reading(100, 100), 40000) == 960);
check('retry unknown', retryAfter(null) === null && retryAfter(reading(1, 1), 500000) === null);

const dir = `${getenv('TMPDIR') ?? '/tmp'}/image-quota-test-${Date.now()}`;
mkdir(dir);
let pages = [],
  closed = 0;
const openUsage = async () => ({ chat: { cdp: { eval: async () => pages.shift() ?? { current: null, weekly: null } } }, close: async () => closed++ });
const meter = quotaMeter(openUsage, dir, { now: () => now, tries: 2, wait: 1 });
const page = (used, weekly) => ({ current: { used, text: 'Resets at 8:52 AM' }, weekly: { used: weekly, text: 'Resets Dec 30 at 6:52 PM' } });

(async () => {
  pages = [{ current: null }, page(80, 47)];
  const r = await meter.read();
  check('read after a slow page', r.current.used == 80 && r.weekly.resetAt == local(2026, 11, 30, 18, 52) && closed == 1);
  check('unreadable', (await meter.read()) === null && closed == 2 && meter.state().reading.current.used == 80);

  let refuse = null;
  const api = imageApi(
    null,
    {},
    {
      dir,
      quota: meter,
      open: async () => ({ chat: { cdp: { closed: false } }, close: async () => {} }),
      make: async () => {
        throw refuse;
      }
    }
  );
  const get = path => api.route(new Request(`http://x/v1${path}`), path.split('?')[0]);
  const post = () =>
    api.route(new Request('http://x/v1/images/generations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'x' }) }), '/images/generations');

  let q = await (await get('/images/quota')).json();
  check('stored', q.object == 'quota' && q.current.used == 80 && q.weekly.reset == 'Resets Dec 30 at 6:52 PM');
  pages = [page(81, 47)];
  q = await (await get('/images/quota?refresh=1')).json();
  check('refresh', q.current.used == 81);

  check('images quota', (await imagesCommand(api, parseImages(['quota']), 'http://x')).current.used == 81);

  refuse = new SiteRefusal('rate_limit', 'limit', 3600);
  pages = [page(99, 47), page(100, 47)];
  const res = await post();
  const want = retryAfter(meter.state().reading);
  check('retry-after from the meters', res.status == 429 && (want === null ? res.headers.get('retry-after') == '3600' : Math.abs(res.headers.get('retry-after') - want) < 5));

  /* two profiles: a refused job blocks its login, the next one runs in the other, each with its own reading */
  const logins = new Logins({ data: {}, save() {} }, { sites: { gemini: {} }, profiles: ['/a', '/b'] });
  let at = '/a';
  const bridge = {
    logins,
    browsers: [{ profile: '/a' }, { profile: '/b' }],
    browser: () => ({ profile: (at = logins.profile('gemini') ?? '/a'), status: () => null }),
    retire: async () => {},
    uncool() {},
    cool() {},
    tabs: async () => [],
    fresh: async () => ({ cdp: {}, waitInput: async () => {} })
  };
  const used = [];
  const two = imageApi(bridge, {}, {
    dir,
    quota: meter,
    open: async () => (used.push(bridge.browser().profile), { chat: { cdp: {} }, close: async () => {} }),
    make: async () => {
      throw new SiteRefusal('rate_limit', 'limit', 3600);
    }
  });
  const ask = () => two.route(new Request('http://x/v1/images/generations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'x' }) }), '/images/generations');
  const first = await ask();
  check('spare profile: retry at once', first.headers.get('retry-after') == '1');
  const second = await ask();
  check('moved on', used.join() == '/a,/b');
  check('all used up: the reset time', +second.headers.get('retry-after') > 1);
})()
  .catch(e => check(`${e.message}\n${e.stack}`, false))
  .finally(() => {
    for(const n of readdir(dir)[0]) if(n[0] != '.') remove(`${dir}/${n}`);
    remove(dir);
    console.log(failed ? `${failed} failed` : 'ok');
    exit(failed ? 1 : 0);
  });
