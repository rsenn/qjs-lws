/**
 * A response of serve() outlives a pause longer than the 30 s lws allows one by
 * default: a handler that goes quiet while streaming (HTTP/1.1 and HTTP/2), and
 * a client that stops reading (node's HTTP/2). See doc/js/bun.md.
 */
import { exit } from 'std';
import * as os from 'os';
import { assertEquals } from './tinytest.js';
import { serve, Response } from '../../lib/serve.js';
import { fetch } from '../../lib/fetch.js';
import { ReadableStream } from '../../lib/lws/streams.js';
import { tlsConnectFlags } from '../../lib/lws/tls.js';

const PAUSE = 35000;
const sleep = ms => new Promise(r => os.setTimeout(r, ms));
const big = new Uint8Array(8 << 20);

function gap() {
  let n = 0;

  return new ReadableStream({
    async pull(controller) {
      if(n++) await sleep(PAUSE);
      controller.enqueue(new Uint8Array([120]));
      if(n == 2) controller.close();
    },
  });
}

const options = { port: 0, hostname: '127.0.0.1', fetch: req => new Response(req.url.endsWith('/big') ? big : gap()) };
const plain = serve({ ...options });
const tls = serve({ ...options, tls: true });
const get = (url, extra) => fetch(url, extra).then(r => r.text(), e => e.message);

/* node's client, the output of which is the number of bytes it got */
async function pausedReader() {
  const script = `
    const c = require('http2').connect('https://127.0.0.1:${tls.port}', { rejectUnauthorized: false });
    const done = text => { process.stdout.write(text); process.exit(0); };
    const r = c.request({ ':path': '/big' });
    let n = 0;
    r.on('response', () => { r.pause(); setTimeout(() => r.resume(), ${PAUSE}); });
    r.on('data', d => (n += d.length));
    r.on('end', () => done(String(n)));
    r.on('error', e => done(e.message));
    setTimeout(() => done('timeout after ' + n), ${PAUSE + 10000});`;
  const [outr, outw] = os.pipe();
  const pid = os.exec(['sh', '-c', `command -v node >/dev/null || { echo -n skip; exit; }; node -e "${script}"`], { block: false, stdout: outw });
  const buf = new ArrayBuffer(4096);
  let got = '';

  os.close(outw);

  await new Promise(done =>
    os.setReadHandler(outr, () => {
      const n = os.read(outr, buf, 0, buf.byteLength);

      if(n > 0) return (got += String.fromCharCode(...new Uint8Array(buf, 0, n)));
      os.setReadHandler(outr, null);
      done();
    }),
  );

  os.waitpid(pid, 0);
  os.close(outr);
  return got;
}

const [h1, h2, paused] = await Promise.all([
  get(`http://127.0.0.1:${plain.port}/`),
  get(`https://127.0.0.1:${tls.port}/`, { sslConnection: tlsConnectFlags({ rejectUnauthorized: false }) }),
  pausedReader(),
]);

assertEquals('xx', h1, 'http/1.1 gap');
assertEquals('xx', h2, 'h2 gap');
if(paused != 'skip') assertEquals(String(big.length), paused, 'paused h2 reader');

plain.stop(true);
tls.stop(true);
exit(0);
