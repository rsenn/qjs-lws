/* resources.mjs: target T8, sockets and file descriptors of this process
   after many requests; qjsm with /proc only (RUNTIMES=qjsm) */
import { assert, base, ctl, exit, fetch, run, sleep } from './harness.mjs';
import * as os from 'os';

const fds = () =>
  os
    .readdir('/proc/self/fd')[0]
    .filter(n => n != '.' && n != '..')
    .map(n => os.readlink('/proc/self/fd/' + n)[0] ?? '');
const sockets = () => fds().filter(t => t.startsWith('socket:')).length;
const get = async (path, options) => (await fetch(base + path, options)).text();

/* sockets and fds gained by fn(), after the closes had time to run */
async function growth(fn, settle = 1500) {
  await get('/echo');
  await sleep(500);
  const before = [fds().length, sockets()];

  await fn();
  await sleep(settle);
  return [fds().length - before[0], sockets() - before[1]];
}

const bounded = async (fn, max, settle) => {
  const [f, s] = await growth(fn, settle);

  assert(f <= max, `${f} more fds, ${s} of them sockets`);
  return `${f} fds, ${s} sockets more`;
};

const times = async (n, fn) => {
  for(let i = 0; i < n; i++) await fn(i);
};

const tests = [
  { id: 'T8', name: '100 requests in sequence', ms: 90000, fn: () => bounded(() => times(100, () => get('/echo')), 2) },
  /* each keeps its connection, until it was idle for the keep-warm time */
  { id: 'T8', name: '100 requests at once, after they were idle', ms: 90000, fn: () => bounded(() => Promise.all(Array.from({ length: 100 }, () => get('/echo'))), 2, 8000) },
  { id: 'T8', name: '50 requests with keepAlive: false', ms: 60000, fn: () => bounded(() => times(50, () => get('/echo', { keepAlive: false })), 2) },
  { id: 'T8', name: '30 requests with tls options', ms: 60000, fn: () => bounded(() => times(30, () => get('/echo', { tls: { rejectUnauthorized: false } })), 2) },
  { id: 'T8', name: '20 refused connections', ms: 60000, fn: () => bounded(() => times(20, () => fetch('http://127.0.0.1:1/', { keepAlive: false }).catch(() => {})), 2) },
  {
    id: 'T8',
    name: '20 requests aborted at once, with tls options',
    ms: 60000,
    fn: () =>
      bounded(
        () =>
          times(20, async () => {
            const c = new AbortController(),
              p = fetch(`${base}/hold?id=t`, { signal: c.signal, tls: { rejectUnauthorized: false } }).catch(() => {});

            c.abort();
            await p;
          }),
        2,
      ),
  },
  {
    id: 'T8',
    name: '20 aborted requests',
    ms: 90000,
    fn: () =>
      bounded(
        () =>
          times(20, async i => {
            const c = new AbortController(),
              p = fetch(`${base}/hold?id=${i}`, { signal: c.signal, keepAlive: false }).catch(() => {});

            await ctl(`/wait?arrived=${i + 2}&ms=2000`);
            c.abort();
            await p;
          }),
        2,
      ),
  },
];

exit((await run(tests)) ? 1 : 0);
