/* serve(): stop() drains, server.timeout(request, seconds), closeIdleConnections()
   over HTTP/2. The clients are node scripts, without node the tests are skipped.
   Run: qjsm tests/unittests/test-serve-drain.js */
import { tests, assert, eq } from './tinytest.js';
import { serve, Response } from '../../lib/serve.js';
import { URL } from '../../lib/lws/url.js';
import * as os from 'os';
import * as std from 'std';

const sleep = ms => new Promise(r => os.setTimeout(r, ms));
const big = 'x'.repeat(8 << 20);

/* the output of a command, without blocking the event loop */
async function run(argv) {
  const [outr, outw] = os.pipe();
  const pid = os.exec(argv, { block: false, stdout: outw });
  const buf = new ArrayBuffer(4096);
  let got = '',
    open = true;

  os.close(outw);
  os.setReadHandler(outr, () => {
    const n = os.read(outr, buf, 0, buf.byteLength);

    if(n > 0) got += String.fromCharCode(...new Uint8Array(buf, 0, n));
    else os.setReadHandler(outr, (open = null));
  });

  for(let t = 0; t < 30000 && open !== null; t += 20) await sleep(20);
  os.waitpid(pid, 0);
  os.close(outr);
  return got;
}

/* wait for what the client does, a fixed delay is too short on a loaded machine */
async function until(condition) {
  for(let t = 0; t < 10000 && !condition(); t += 10) await sleep(10);
  assert(condition(), 'did not happen');
}

const node = (await run(['sh', '-c', 'command -v node'])) != '';

/* `body` is node code, say(text) collects the output, done() ends it */
function client(body) {
  const script = `
    const http = require('http'), http2 = require('http2'), net = require('net');
    const insecure = { rejectUnauthorized: false };
    const out = [], say = s => out.push(s), done = () => { process.stdout.write(out.join()); process.exit(0); };
    setTimeout(() => { say('timeout'); done(); }, 15000);
    const h2get = (c, path, then) => { const r = c.request({ ':path': path }); let n = 0, status;
      r.on('response', h => (status = h[':status'])); r.on('data', d => (n += d.length)); r.on('error', () => {});
      r.on('close', () => then(status === undefined ? 'refused' : status + ':' + n)); };
    const h1get = (port, path, then, agent) => http.get({ port, path, agent }, r => { let n = 0; r.on('data', d => (n += d.length)); r.on('end', () => then(r.statusCode + ':' + n)); }).on('error', () => then('refused'));
    ${body}`;

  return run(['node', '-e', script]);
}

function start(tls) {
  let server;
  const events = [];

  server = serve({
    hostname: '127.0.0.1',
    port: 0,
    tls,
    websocket: { open: ws => (events.push('ws open'), ws.send('hi')), message() {}, close: () => events.push('ws closed') },
    fetch: (req, s) => {
      if(s.upgrade(req)) return;

      const { pathname, searchParams } = new URL(req.url);

      events.push(pathname);
      const after = (ms, body) => new Promise(r => os.setTimeout(() => r(new Response(body)), ms));

      if(searchParams.has('timeout')) s.timeout(req, +searchParams.get('timeout'));
      if(pathname == '/post') return req.text().then(body => after(2500, body));
      if(pathname == '/slow') return after(1000, 'slow');
      if(pathname == '/slower') return after(2500, 'slower');
      if(pathname == '/slowest') return after(17000, 'slowest');
      if(pathname == '/big') return new Response(big);
      if(pathname == '/idle') return new Response(String(s.closeIdleConnections()));
      return new Response('ok');
    },
  });

  return { server, events };
}

/* stop(), and whether its promise settled */
function stop(server, ...args) {
  const state = { done: false };

  state.promise = server.stop(...args).then(() => (state.done = true));
  return state;
}

for(const tls of [undefined, true]) {
  const name = tls ? 'HTTP/2' : 'HTTP/1.1';
  const connect = port => (tls ? `const c = http2.connect('https://127.0.0.1:${port}', insecure); c.on('error', () => {});` : '');

  await tests({
    async [`${name}: stop() answers what it has, refuses new requests and ends`]() {
      if(!node) return console.log('skipped: no node');

      const { server, events } = start(tls);
      const port = server.port;
      const result = client(
        tls
          ? `${connect(port)} let left = 3; const end = s => { say(s); if(!--left) done(); };
             h2get(c, '/slow', end); h2get(c, '/big', end); setTimeout(() => h2get(c, '/', end), 500);`
          : `let left = 3; const end = s => { say(s); if(!--left) done(); }, agent = new http.Agent({ keepAlive: true });
             h1get(${port}, '/slow', end); h1get(${port}, '/big', end); setTimeout(() => h1get(${port}, '/', end), 500);`,
      );

      await until(() => events.includes('/slow') && events.includes('/big'));
      const state = stop(server);

      eq((await result).split(',').sort().join(), `200:4,200:${big.length},refused`);
      await state.promise;
    },

    async [`${name}: stop() does not wait for idle or silent connections`]() {
      if(!node) return console.log('skipped: no node');

      const { server, events } = start(tls);
      const port = server.port;
      const result = client(
        tls
          ? `${connect(port)} h2get(c, '/', s => say(s)); net.connect(${port}); c.on('close', () => done());`
          : `h1get(${port}, '/', s => say(s), new http.Agent({ keepAlive: true })); net.connect(${port}).on('close', () => done()).on('error', () => {});`,
      );

      await until(() => events.includes('/'));
      await sleep(200);

      const state = stop(server),
        since = Date.now();

      await state.promise;
      assert(Date.now() - since < 2000, 'took ' + (Date.now() - since));
      eq(await result, '200:2');
    },

    async [`${name}: stop() waits for a WebSocket, stop(true) does not`]() {
      if(!node) return console.log('skipped: no node');

      for(const force of [false, true]) {
        const { server, events } = start(tls);
        const port = server.port;
        const result = client(
          tls
            ? `${connect(port)} c.on('remoteSettings', () => { const r = c.request({ ':method': 'CONNECT', ':protocol': 'websocket', ':path': '/ws', 'sec-websocket-version': '13' }); r.on('data', () => setTimeout(() => r.end(Buffer.from([0x88, 0x80, 0, 0, 0, 0])), 1000)); r.on('error', () => {}); r.on('close', () => done()); });`
            : `http.get({ port: ${port}, path: '/ws', headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==' } }).on('upgrade', (res, s) => { setTimeout(() => s.write(Buffer.from([0x88, 0x80, 0, 0, 0, 0])), 1000); s.on('data', () => {}); s.on('error', () => {}); s.on('close', done); });`,
        );

        await until(() => events.includes('ws open'));

        const state = stop(server);

        await sleep(200);
        eq(state.done, false);

        if(force) {
          server.stop(true);
          await sleep(200);
          eq(state.done, true);
        }

        await state.promise;
        await result;
        if(!force) eq(events.at(-1), 'ws closed');
      }
    },

    async [`${name}: server.timeout(request, seconds) is that request's`]() {
      if(!node) return console.log('skipped: no node');

      const { server } = start(tls);
      const port = server.port;
      /* one after the other on one connection */
      const get = path => (tls ? `h2get(c, '${path}', s => { say(s); ` : `h1get(${port}, '${path}', s => { say(s); `);
      const script = `${connect(port)} const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
        ${[
          '/slower?timeout=1',
          '/?timeout=1',
          '/slower',
          '/slower?timeout=0',
        ]
          .map(path => (tls ? `h2get(c, '${path}', s => { say(s);` : `h1get(${port}, '${path}', s => { say(s);`))
          .join('\n')} done(); ${(tls ? '});' : '}, agent);').repeat(4)}`;

      /* the last one with a server-wide timeout it takes back */
      const result = client(script);

      eq(await result, 'refused,200:2,200:6,200:6');
      server.timeout(1);
      eq(
        await client(`${connect(port)} ${tls ? `h2get(c, '/slower?timeout=0'` : `h1get(${port}, '/slower?timeout=0'`}, s => { say(s); done(); });`),
        '200:6',
      );
      await server.stop(true);
    },

    async [`${name}: server.timeout() holds after a request body`]() {
      const { server } = start(tls);
      const url = `${tls ? 'https' : 'http'}://127.0.0.1:${server.port}/post`;
      const curl = query => run(['curl', '-sk', '-m10', '--data-binary', 'abc', '-w', '%{http_code}', url + query]);

      eq(await curl('?timeout=1'), '000');
      eq(await curl('?timeout=0'), 'abc200');
      await server.stop(true);
    },

    async [`${name}: stop() does not cut a slowly read response`]() {
      const { server, events } = start(tls);
      const url = `${tls ? 'https' : 'http'}://127.0.0.1:${server.port}/big`;
      const result = run(['curl', '-sk', '-m20', '--limit-rate', '3M', '-o', '/dev/null', '-w', '%{size_download}', url]);

      await until(() => events.includes('/big'));

      const state = stop(server);

      eq(await result, String(big.length));
      await state.promise;
    },

    async [`${name}: a handler slower than lws's 15 s default needs server.timeout()`]() {
      const { server } = start(tls);
      const url = `${tls ? 'https' : 'http'}://127.0.0.1:${server.port}/slowest`;
      const curl = query => run(['curl', '-sk', '-m30', '-o', '/dev/null', '-w', '%{http_code}', url + query]);
      const got = await Promise.all([curl('?timeout=0'), curl('?timeout=30'), curl('')]);

      eq(got.join(), '200,200,000');
      await server.stop(true);
    },

    async [`${name}: closeIdleConnections()`]() {
      if(!node) return console.log('skipped: no node');

      const { server } = start(tls);
      const port = server.port;
      /* an idle connection and a busy one, asked from a third */
      const result = client(
        tls
          ? `const a = http2.connect('https://127.0.0.1:${port}', insecure), b = http2.connect('https://127.0.0.1:${port}', insecure);
             let left = 2; const end = () => { if(!--left) done(); };
             a.on('close', () => { say('idle closed'); end(); }); h2get(a, '/', () => {});
             h2get(b, '/slower', s => { say(s); end(); });
             setTimeout(() => { const c = http2.connect('https://127.0.0.1:${port}', insecure); h2get(c, '/idle', s => say(s)); }, 1500);`
          : `let left = 2; const end = () => { if(!--left) done(); }, agent = new http.Agent({ keepAlive: true });
             h1get(${port}, '/', () => {}, agent).on('socket', s => s.on('close', () => { say('idle closed'); end(); }));
             h1get(${port}, '/slower', s => { say(s); end(); });
             setTimeout(() => h1get(${port}, '/idle', s => say(s)), 1500);`,
      );
      const got = (await result).split(',');

      /* 1 closed: the length of the answer is 1 */
      eq(got.sort().join(), '200:1,200:6,idle closed');
      await server.stop(true);
    },
  });
}

std.exit(0);
