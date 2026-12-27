/* scenarios.mjs: the targets of doc/js/fetch-connections.md through fetch()
   only, the same on qjsm, bun and node */
import { assert, base, ctl, equal, exit, fails, fetch, run, sleep, within, runtime } from './harness.mjs';

/* a test that failed early leaves requests behind: their rejection must not end the run */
const post = (path, body = '{}', options = {}) => {
  const p = fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body, ...options });

  p.catch(() => {});
  return p;
};
const echo = async (options = {}) => (await post('/echo', '{}', options)).json();
const arrived = async (n, what) => assert((await ctl(`/wait?arrived=${n}`)).ok, `${what}: the server saw fewer than ${n} requests`);

/* reader of a response, next() is the next piece as text */
function reading(res) {
  const reader = res.body.getReader(),
    decoder = new TextDecoder();

  return {
    reader,
    async next() {
      const { done, value } = await reader.read();
      return done ? null : decoder.decode(value, { stream: true });
    },
    async rest() {
      let text = '',
        piece;

      while((piece = await this.next()) !== null) text += piece;
      return text;
    },
  };
}

/* n streams that stay open until released */
async function openStreams(n) {
  const all = Array.from({ length: n }, (_, i) => post(`/stream?id=s${i}`));

  await arrived(n, `${n} concurrent streams`);
  return Promise.all(all);
}

const releaseStreams = async n => {
  for(let i = 0; i < n; i++) await ctl(`/release?id=s${i}`);
};

const tests = [
  {
    id: 'T1',
    name: 'a request is answered while another streams',
    async fn() {
      const [a] = await openStreams(1);
      const b = await within(3000, echo(), 'second request');

      await releaseStreams(1);
      assert((await a.text()).includes('last s0'));
      return `connections ${b.conn}`;
    },
  },
  {
    id: 'T1',
    name: '8 streams reach the server before any of them ends',
    async fn() {
      const all = await openStreams(8);

      await releaseStreams(8);
      const texts = await Promise.all(all.map(r => r.text()));
      texts.forEach((t, i) => assert(t.includes(`first s${i}`) && t.includes(`last s${i}`), `stream ${i} got ${JSON.stringify(t)}`));
      return `${(await ctl('/stats')).opened} connections`;
    },
  },
  {
    id: 'T2',
    name: '20 requests in sequence use one connection',
    async fn() {
      const t0 = Date.now();

      for(let i = 0; i < 20; i++) await echo();
      const each = (Date.now() - t0) / 20;

      assert(each < 100, `${each} ms per request`);
      equal((await ctl('/stats')).opened, 1, 'connections');
      return `${each} ms per request`;
    },
  },
  {
    id: 'T2',
    name: 'the connection is still there after 8 s idle',
    ms: 20000,
    async fn() {
      await echo();
      await sleep(8000);
      await echo();
      equal((await ctl('/stats')).opened, 1, 'connections');
    },
  },
  {
    id: 'T2',
    name: 'a connection the server dropped is replaced unnoticed',
    async fn() {
      await echo();
      await ctl('/drop');
      await sleep(100);
      equal((await within(3000, echo())).method, 'POST');
    },
  },
  {
    id: 'T3',
    name: 'connections are reused after a burst of 32',
    async fn() {
      await Promise.all(Array.from({ length: 32 }, () => echo()));
      const { opened } = await ctl('/stats');

      for(let i = 0; i < 8; i++) await echo();
      const after = (await ctl('/stats')).opened;

      assert(opened <= 32, `${opened} connections for 32 requests`);
      equal(after, opened, 'new connections after the burst');
      return `${opened} connections for the burst`;
    },
  },
  {
    id: 'T3',
    name: 'two rounds of 8 streams need no more than 8 connections',
    async fn() {
      for(let round = 0; round < 2; round++) {
        await ctl('/release?id=none');
        const all = Array.from({ length: 8 }, (_, i) => post(`/stream?id=r${round}-${i}`));

        await arrived(8 * (round + 1), 'round ' + round);
        for(let i = 0; i < 8; i++) await ctl(`/release?id=r${round}-${i}`);
        await Promise.all((await Promise.all(all)).map(r => r.text()));
      }

      const { opened } = await ctl('/stats');
      assert(opened <= 8, `${opened} connections`);
      return `${opened} connections`;
    },
  },
  {
    id: 'T4',
    name: 'a POST the server dropped on a new connection is not sent again',
    async fn() {
      await fails(3000, post('/die'), 'fetch');
      await sleep(300);
      equal((await ctl('/stats')).requests.filter(r => r.path == '/die').length, 1, 'times the server got it');
    },
  },
  {
    id: 'T4',
    name: 'a POST dropped on a reused connection is sent once more at most',
    async fn() {
      await echo();
      await fails(3000, post('/die'), 'fetch');
      await sleep(300);
      const times = (await ctl('/stats')).requests.filter(r => r.path == '/die').length;

      assert(times <= 2, `the server got it ${times} times`);
      return `server got it ${times}x`;
    },
  },
  {
    id: 'T5',
    name: 'headers after 25 s are waited for',
    ms: 40000,
    async fn() {
      equal(await (await post('/delay?ms=25000')).text(), 'late');
    },
  },
  {
    id: 'T5',
    name: 'a stream silent for 25 s goes on',
    ms: 40000,
    async fn() {
      equal(await (await post('/gap?ms=25000')).text(), 'data: before\n\ndata: after\n\n');
    },
  },
  {
    id: 'T6',
    name: 'an already aborted signal sends nothing',
    async fn() {
      const c = new AbortController();

      c.abort();
      equal((await fails(2000, post('/echo', '{}', { signal: c.signal }), 'fetch')).name, 'AbortError');
      equal((await ctl('/stats')).requests.length, 0, 'requests');
    },
  },
  {
    id: 'T6',
    name: 'abort at once fails the request',
    async fn() {
      const c = new AbortController(),
        p = post('/hold?id=x', '{}', { signal: c.signal });

      c.abort();
      equal((await fails(2000, p, 'fetch')).name, 'AbortError');
      await sleep(300);
      const s = await ctl('/stats');
      equal(s.aborted.length, s.requests.length, 'requests the server still holds');
    },
  },
  {
    id: 'T6',
    name: 'abort while waiting for headers leaves the other request',
    async fn() {
      const c = new AbortController(),
        a = post('/hold?id=a', '{}', { signal: c.signal }),
        b = post('/hold?id=b');

      await arrived(2, 'both held');
      c.abort();
      equal((await fails(2000, a, 'aborted fetch')).name, 'AbortError');
      assert((await ctl('/wait?aborted=1')).ok, 'the server did not see the abort');
      await ctl('/release?id=b');
      equal(await (await within(3000, b, 'other request')).text(), 'held b');
      equal((await ctl('/stats')).aborted.length, 1, 'aborted on the server');
    },
  },
  {
    id: 'T6',
    name: 'abort in mid stream fails the reader and reaches the server',
    async fn() {
      const c = new AbortController(),
        res = await post('/stream?id=a', '{}', { signal: c.signal }),
        r = reading(res);

      await r.next();
      c.abort();
      equal((await fails(2000, r.next(), 'read after abort')).name, 'AbortError');
      assert((await ctl('/wait?aborted=1')).ok, 'the server did not see the abort');
    },
  },
  {
    id: 'T6',
    name: 'reader.cancel() reaches the server',
    async fn() {
      const r = reading(await post('/stream?id=a'));

      await r.next();
      await within(2000, r.reader.cancel(), 'cancel');
      assert((await ctl('/wait?aborted=1')).ok, 'the server did not see it');
    },
  },
  {
    id: 'T6',
    name: 'the request after an abort or a cancel is answered',
    async fn() {
      for(let i = 0; i < 5; i++) {
        const c = new AbortController(),
          p = post('/hold?id=' + i, '{}', { signal: c.signal });

        c.abort();
        await fails(2000, p, 'fetch');
        await echo();

        const res = await post('/stream?id=c' + i);
        await within(2000, res.body.cancel(), 'cancel');
        await echo();
      }
    },
  },
  {
    id: 'T6',
    name: 'abort after the end does not touch the next request',
    async fn() {
      const c = new AbortController();

      await echo({ signal: c.signal });
      const next = post('/hold?id=n');
      await arrived(2, 'next request');
      c.abort();
      await sleep(100);
      await ctl('/release?id=n');
      equal(await (await within(3000, next, 'next request')).text(), 'held n');
    },
  },
  {
    id: 'R',
    name: 'a redirect reaches each url once, with the method and body the status asks for',
    async fn() {
      for(const [s, method, after] of [[301, 'POST', 'GET'], [302, 'POST', 'GET'], [302, 'PUT', 'PUT'], [303, 'PUT', 'GET'], [307, 'POST', 'POST'], [308, 'PUT', 'PUT'], [302, 'DELETE', 'DELETE']]) {
        await ctl('/reset');
        const res = await fetch(`${base}/redirect?s=${s}&to=/seen`, { method, body: 'abc' });
        const seen = await res.json();
        const what = `${s} ${method}`;

        equal(seen.method, after, what);
        equal(seen.body, after == 'GET' ? '' : 'abc', what + ' body');
        /* bun also drops it where the method is kept */
        if(after == 'GET' || runtime != 'bun') equal(seen.type != null, after != 'GET', what + ' content-type');
        equal(res.redirected, true, what);
        assert(res.url.endsWith('/seen'), res.url);
        equal((await ctl('/stats')).requests.length, 2, what + ' requests');
      }
    },
  },
  {
    id: 'R',
    name: 'another origin gets no credentials, the same one does',
    async fn() {
      const headers = { authorization: 'secret', 'x-custom': '1' };
      const other = base.replace('127.0.0.1', 'localhost');
      const same = await (await fetch(`${base}/redirect?s=307&to=/seen`, { headers })).json();
      const cross = await (await fetch(`${base}/redirect?s=307&to=${encodeURIComponent(other + '/seen')}`, { headers })).json();

      equal(same.auth, 'secret', 'same origin');
      equal(cross.auth, null, 'another origin');
      equal(cross.custom, '1', 'other headers');
    },
  },
  {
    id: 'R',
    name: 'manual, error, a loop, no location and a bad one',
    async fn() {
      const get = (query, options) => fetch(`${base}/redirect?${query}`, options);
      const manual = await get('s=302&to=/seen', { redirect: 'manual' });

      equal(manual.status, 302);
      equal(manual.headers.get('location'), '/seen');
      equal(await manual.text(), 'moved');
      equal((await fails(2000, get('s=302&to=/seen', { redirect: 'error' }), 'error mode')).name, 'TypeError');
      equal((await get('s=301')).status, 301, 'no location');
      equal((await fails(2000, get('s=302&to=ftp://x/'), 'ftp')).name, 'TypeError');
      equal((await fails(2000, get('s=302&to=http://%5B'), 'bad url')).name, 'TypeError');

      await ctl('/reset');
      equal((await fails(8000, fetch(base + '/loop'), 'loop')).name, 'TypeError');
      /* the standard says 20 redirects, bun follows 126 */
      if(runtime != 'bun') equal((await ctl('/stats')).requests.length, 21, 'requests of a loop');
    },
  },
  {
    id: 'R',
    name: 'two hops, a long 3xx body, connection: close',
    async fn() {
      const next = encodeURIComponent('/redirect?s=307&to=/seen');

      equal((await (await fetch(`${base}/redirect?s=302&to=${next}`, { method: 'POST', body: 'abc' })).json()).method, 'GET', '302 then 307');
      for(const extra of ['big', 'close']) equal((await (await fetch(`${base}/redirect?s=307&to=/seen&${extra}`, { method: 'POST', body: 'abc' })).json()).body, 'abc', extra);
      equal((await echo()).method, 'POST', 'the next request');
    },
  },
  {
    id: 'R',
    name: 'abort after a redirect fails it',
    async fn() {
      const c = new AbortController(),
        p = fetch(`${base}/redirect?s=302&to=/hold?id=r`, { signal: c.signal });

      await arrived(2, 'second hop');
      c.abort();
      equal((await fails(2000, p, 'fetch')).name, 'AbortError');
      equal((await echo()).method, 'POST', 'the next request');
    },
  },
  {
    id: 'T7',
    name: 'a body shorter than its content-length is an error',
    async fn() {
      const res = await post('/truncate?mode=length');
      await fails(3000, res.text(), 'text()');
    },
  },
  {
    id: 'T7',
    name: 'a chunked body cut off is an error',
    async fn() {
      const res = await post('/truncate?mode=chunked');
      await fails(3000, res.text(), 'text()');
    },
  },
  {
    id: 'D',
    name: 'multibyte SSE text written byte by byte arrives whole',
    async fn() {
      equal(await reading(await post('/split')).rest(), 'data: grüße 🚀 漢字\n\n');
    },
  },
  {
    id: 'D',
    name: 'a 4 MiB request body arrives whole',
    ms: 30000,
    async fn() {
      const body = 'x'.repeat(4 * 1024 * 1024),
        r = await (await post('/echo', body)).json();

      equal(r.bytes, body.length, 'bytes');
      equal(r.sum, (body.length * 120) >>> 0, 'content');
    },
  },
  {
    id: 'D',
    name: 'an 8 MiB response read slowly arrives whole',
    ms: 60000,
    async fn() {
      const n = 8 * 1024 * 1024,
        { reader } = reading(await post('/big?n=' + n));
      let total = 0,
        pieces = 0;

      for(;;) {
        const { done, value } = await reader.read();
        if(done) break;
        for(let i = 0; i < value.length; i += 997) assert(value[i] === (total + i) % 251, 'wrong byte at ' + (total + i));
        total += value.length;
        if(++pieces % 16 == 0) await sleep(1);
      }

      equal(total, n, 'bytes');
    },
  },
  {
    id: 'D',
    name: 'a 429 has its headers and body, the connection is kept',
    async fn() {
      const res = await post('/status?code=429');

      equal(res.status, 429);
      equal(res.headers.get('retry-after'), '7');
      assert((await res.text()).includes('mock says no'));
      await echo();
      equal((await ctl('/stats')).opened, 1, 'connections');
    },
  },
  {
    id: 'D',
    name: 'connection: close is honoured and the next request works',
    async fn() {
      equal(await (await post('/close')).text(), 'bye');
      await within(3000, echo(), 'next request');
      equal((await ctl('/stats')).opened, 2, 'connections');
    },
  },
];

exit((await run(tests)) ? 1 : 0);
