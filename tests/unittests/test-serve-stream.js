/* serve(): streamed (ReadableStream) responses over HTTP/1.1 and HTTP/2, curl
   is the client. Run: qjsm tests/unittests/test-serve-stream.js */
import { tests, eq } from './tinytest.js';
import { serve, Response } from '../../lib/serve.js';
import { ReadableStream } from '../../lib/lws/streams.js';
import { URL } from '../../lib/lws/url.js';
import * as os from 'os';
import * as std from 'std';

const sleep = ms => new Promise(r => os.setTimeout(r, ms));

/* the output of a command, without blocking the event loop */
async function run(argv) {
  const [outr, outw] = os.pipe();
  const pid = os.exec(argv, { block: false, stdout: outw });
  const buf = new ArrayBuffer(65536);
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

const fill = (size, ch) => new Uint8Array(size).fill(ch.charCodeAt(0));

/* a stream of `chunks`, `gap` ms apart, the first one at once */
const drip = (chunks, gap) =>
  new ReadableStream({
    start(controller) {
      let i = 0;
      const next = () => {
        if(i < chunks.length) controller.enqueue(chunks[i++]);
        if(i < chunks.length) os.setTimeout(next, gap);
        else controller.close();
      };

      next();
    },
  });

/* wsi.respond() with a length the body does not have, on the HTTP/2 stream of
   the request: nothing past the body may go out */
let server_of_long;

function respondTooLong() {
  const wsi = server_of_long.context.sockets().find(w => w.h2 && w.method);

  wsi.respond(200, 4096, 'hi', {});
  return new Promise(() => {});
}

const options = {
  hostname: '127.0.0.1',
  port: 0,
  fetch: req => {
    const { pathname } = new URL(req.url);
    const text = s => fill(1, s);

    if(pathname == '/too-long') return respondTooLong();
    if(pathname == '/declared') return new Response(drip([fill(1000, 'a'), fill(1000, 'b')], 100), { headers: { 'content-length': '2000' } });

    if(pathname == '/drip') return new Response(drip([text('a'), text('b'), text('c')], 200));
    /* longer apart than lws's own 5 s and 15 s timeouts */
    if(pathname == '/slow') return new Response(drip([text('a'), text('b')], 17000));
    if(pathname == '/empty-chunks') return new Response(drip([new Uint8Array(0), text('a'), new Uint8Array(0), text('b')], 100));
    if(pathname == '/nothing') return new Response(drip([], 0));
    if(pathname == '/large') return new Response(drip([fill(3 << 20, 'a'), fill(3 << 20, 'b'), fill(2 << 20, 'c')], 50));
    return new Response('?', { status: 404 });
  },
};

const plain = serve(options),
  tls = serve({ ...options, tls: true });

for(const [name, base, flags, version] of [
  ['HTTP/1.1', `http://127.0.0.1:${plain.port}`, ['--http1.1'], '1.1'],
  ['HTTP/2', `https://127.0.0.1:${tls.port}`, ['-k', '--http2'], '2'],
]) {
  const curl = (path, ...more) => run(['curl', '-s', '-m40', ...flags, ...more, '-w', ' %{http_code} %{http_version} %{exitcode}', base + path]);
  const ok = body => `${body} 200 ${version} 0`;

  await tests({
    async [`${name}: every chunk of a stream arrives`]() {
      eq(await curl('/drip'), ok('abc'));
      eq(await curl('/empty-chunks'), ok('ab'));
      eq(await curl('/nothing'), ok(''));
    },

    async [`${name}: large chunks arrive whole, also read slowly`]() {
      const count = 'curl -s -m40 ' + flags.join(' ') + ' --limit-rate 6M ' + base + '/large | tr -s abc | tr -d "\\n"; echo; curl -s -m40 ' + flags.join(' ') + ' ' + base + '/large | wc -c';

      eq(await run(['sh', '-c', count]), `abc\n${8 << 20}\n`);
    },

    async [`${name}: a stream may pause longer than the lws timeouts`]() {
      eq(await curl('/slow'), ok('ab'));
    },
  });
}

server_of_long = tls;

await tests({
  async 'HTTP/2: respond() sends no more than the body, whatever length it is given'() {
    eq(await run(['sh', '-c', `curl -sk -m5 --http2 https://127.0.0.1:${tls.port}/too-long | wc -c`]), '2\n');
  },

  async 'HTTP/2: streams on one connection all end cleanly'() {
    if(!(await run(['sh', '-c', 'command -v node']))) return console.log('skipped: no node');

    /* node, unlike curl, tells a reset after the last byte */
    const script = `
      const c = require('http2').connect('https://127.0.0.1:${tls.port}', { rejectUnauthorized: false });
      const get = path => new Promise(done => { const r = c.request({ ':path': path }); let n = 0;
        r.on('data', d => (n += d.length)); r.on('error', () => {}); r.on('close', () => done(n + ':' + r.rstCode)); });
      Promise.all([get('/drip'), get('/drip'), get('/declared')])
        .then(async first => { process.stdout.write([...first, await get('/large'), await get('/drip')].join()); process.exit(0); });
      setTimeout(() => process.exit(1), 20000);`;

    eq(await run(['node', '-e', script]), `3:0,3:0,2000:0,${8 << 20}:0,3:0`);
  },

  async 'stop() waits for a stream in progress'() {
    for(const [scheme, tlsOption, flag] of [['http', undefined, '--http1.1'], ['https', true, '--http2']]) {
      const server = serve({ ...options, tls: tlsOption });
      const result = run(['curl', '-sk', '-m20', flag, `${scheme}://127.0.0.1:${server.port}/drip`]);

      /* between the first chunk and the last */
      await sleep(250);
      await server.stop();
      eq(await result, 'abc');
    }
  },
});

std.exit(0);
