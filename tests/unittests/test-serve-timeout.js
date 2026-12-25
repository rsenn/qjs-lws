/* serve(): how long a handler may take. No limit by default, idleTimeout and
   server.timeout() set one for requests with and without a body, 0 is none.
   curl is the client. Run: qjsm tests/unittests/test-serve-timeout.js */
import { tests, assert, eq } from './tinytest.js';
import { serve, Response } from '../../lib/serve.js';
import { URL } from '../../lib/lws/url.js';
import * as os from 'os';
import * as std from 'std';

const sleep = ms => new Promise(r => os.setTimeout(r, ms));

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

  for(let t = 0; t < 60000 && open !== null; t += 20) await sleep(20);
  os.waitpid(pid, 0);
  os.close(outr);
  return got;
}

/* ?wait=ms before the answer, ?t=seconds for server.timeout(request, t) */
async function fetch(req, server) {
  const { searchParams } = new URL(req.url);

  if(searchParams.has('t')) server.timeout(req, +searchParams.get('t'));
  if(req.method == 'POST' && !searchParams.has('early')) await req.text();
  await sleep(+(searchParams.get('wait') ?? 0));
  return new Response('ok');
}

for(const tls of [undefined, true]) {
  const name = tls ? 'HTTP/2' : 'HTTP/1.1';
  const start = more => serve({ hostname: '127.0.0.1', port: 0, tls, fetch, ...more });
  const flags = tls ? ['-k', '--http2'] : ['--http1.1'];

  /* the status of a GET and of a POST, '000' when cut */
  const both = async (server, query) => {
    const url = `${tls ? 'https' : 'http'}://127.0.0.1:${server.port}/${query}`;
    const curl = (...more) => run(['curl', '-s', '-m50', ...flags, '-o', '/dev/null', '-w', '%{http_code}', ...more, url]);

    return (await Promise.all([curl(), curl('--data-binary', 'abc')])).join();
  };

  await tests({
    async [`${name}: no limit by default, with and without a request body`]() {
      const server = start();

      eq(await both(server, '?wait=22000'), '200,200');
      await server.stop(true);
    },

    async [`${name}: idleTimeout and server.timeout() limit both, 0 is none`]() {
      const server = start({ idleTimeout: 2 });
      const unlimited = start({ idleTimeout: 0 });

      eq(await both(server, '?wait=5000'), '000,000');
      eq(await both(server, '?wait=200'), '200,200');
      eq(await both(unlimited, '?wait=7000'), '200,200');
      unlimited.timeout(2);
      eq(await both(unlimited, '?wait=5000'), '000,000');
      unlimited.timeout(0);
      eq(await both(unlimited, '?wait=7000'), '200,200');
      await server.stop(true);
      await unlimited.stop(true);
    },

    async [`${name}: server.timeout(request) wins over the server-wide one`]() {
      const server = start({ idleTimeout: 2 });
      const unlimited = start();

      eq(await both(server, '?t=0&wait=7000'), '200,200');
      eq(await both(server, '?t=20&wait=5000'), '200,200');
      eq(await both(unlimited, '?t=2&wait=5000'), '000,000');
      await server.stop(true);
      await unlimited.stop(true);
    },

    async [`${name}: a POST without a body, an answer before the body is in`]() {
      const server = start();
      const url = `${tls ? 'https' : 'http'}://127.0.0.1:${server.port}/?wait=18000`;

      eq(await run(['curl', '-s', '-m50', ...flags, '-X', 'POST', '-w', ' %{http_code}', url]), 'ok 200');
      await server.stop(true);
    },
  });
}

await tests({
  async 'an idle keep-alive connection is still closed'() {
    if(!(await run(['sh', '-c', 'command -v node']))) return console.log('skipped: no node');

    const server = serve({ hostname: '127.0.0.1', port: 0, fetch });
    /* the second is answered before its body is in: that completes on a finished request */
    const requests = ['GET / HTTP/1.1\r\nHost: x\r\n\r\n', 'POST /?early HTTP/1.1\r\nHost: x\r\nContent-Length: 3\r\n\r\n'];

    for(const request of requests) {
      /* seconds until the server closes, the body sent half a second after the head */
      const script = `
        const s = require('net').connect(${server.port}, '127.0.0.1'), since = Date.now();
        let got = '';
        s.write(${JSON.stringify(request)});
        setTimeout(() => ${request.startsWith('POST')} && s.write('abc'), 500);
        s.on('data', d => (got += d)); s.on('error', () => {});
        const done = text => { process.stdout.write(text + ' ' + got.split(' ')[1]); process.exit(0); };
        s.on('close', () => done(Date.now() - since < 15000 ? 'closed' : 'late'));
        setTimeout(() => done('open'), 20000);`;

      eq(await run(['node', '-e', script]), 'closed 200');
    }

    await server.stop();
  },
});

std.exit(0);
