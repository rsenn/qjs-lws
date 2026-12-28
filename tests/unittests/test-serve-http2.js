/* serve() over HTTP/2 (tls, ALPN): what the fetch handler sees there. curl is the client.
   Run: qjsm tests/unittests/test-serve-http2.js */
import { tests, assert, eq } from './tinytest.js';
import { fetch } from '../../lib/fetch.js';
import { generateSelfSignedCert, tlsConnectFlags } from '../../lib/lws/tls.js';
import { httpClient } from '../../lib/lws/protocols.js';
import createContext from '../../lib/lws/context.js';
import { toString, CONTEXT_PORT_NO_LISTEN, LCCSCF_PIPELINE, LWS_SERVER_OPTION_DO_SSL_GLOBAL_INIT, LWS_SERVER_OPTION_H2_PRIOR_KNOWLEDGE } from 'lws.so';
import { serve, Response } from '../../lib/serve.js';
import { ReadableStream } from '../../lib/lws/streams.js';
import { URL } from '../../lib/lws/url.js';
import * as os from 'os';
import * as std from 'std';

const sleep = ms => new Promise(r => os.setTimeout(r, ms));

const seen = [];

const options = {
  hostname: '127.0.0.1',
  port: 0,
  tls: true,
  websocket: { open: ws => ws.send('tag ' + ws.data?.tag), message() {} },
  fetch: async (req, s) => {
    const { pathname } = new URL(req.url);

    if(pathname == '/ws' || pathname == '/deny') {
      seen.push(req.method + ' ' + pathname);
      if(pathname == '/ws' && s.upgrade(req, { data: { tag: 'mine' } })) return;
      return new Response('denied', { status: 403 });
    }

    return new Response(JSON.stringify({ ip: s.requestIP(req)?.address ?? null, length: (await req.arrayBuffer()).byteLength }));
  },
};

const server = serve(options);
const h2only = serve({ ...options, http1: false });

/* RFC 8441: a websocket as an extended CONNECT stream. Neither curl nor this
   library has a client for it, node does */
async function h2websocket(path, protocol) {
  const script = `
    const c = require('http2').connect('https://127.0.0.1:${server.port}', { rejectUnauthorized: false });
    const done = text => { process.stdout.write(text); process.exit(0); };
    c.on('remoteSettings', () => {
      const r = c.request({ ':method': 'CONNECT', ':protocol': 'websocket', ':path': '${path}', 'sec-websocket-version': '13'${protocol ? `, 'sec-websocket-protocol': '${protocol}'` : ''} });
      let status, data = '';
      r.on('response', h => (status = h[':status']));
      r.on('data', d => { data += d.subarray(2).toString(); done(status + ' ' + data); });
      r.on('error', () => {});
      r.on('close', () => done('refused'));
    });
    setTimeout(() => done('timeout'), 4000);`;

  return run(`node -e "${script}"`);
}

/* the output of a shell command, without blocking the event loop */
async function run(command) {
  const [outr, outw] = os.pipe();
  const pid = os.exec(['sh', '-c', command], { block: false, stdout: outw });
  const buf = new ArrayBuffer(4096);
  let got = '',
    open = true;

  os.close(outw);
  os.setReadHandler(outr, () => {
    const n = os.read(outr, buf, 0, buf.byteLength);

    if(n > 0) got += String.fromCharCode(...new Uint8Array(buf, 0, n));
    else os.setReadHandler(outr, (open = null));
  });

  for(let t = 0; t < 12000 && open !== null; t += 20) await sleep(20);
  os.waitpid(pid, 0);
  os.close(outr);
  return got;
}

const curl = args => run(`curl -sk -m10 ${args}`);
const node = (await run('command -v node')) != '';

await tests({
  async 'requestIP() and a request body over HTTP/2'() {
    const out = await curl(`--http2 -d hello -w ' %{http_version}' https://127.0.0.1:${server.port}/`);

    eq(out, '{"ip":"127.0.0.1","length":5} 2');
  },

  async 'a WebSocket over HTTP/2 goes through fetch() and server.upgrade()'() {
    if(!node) return console.log('skipped: no node');

    eq(await h2websocket('/ws'), '200 tag mine');
    eq(await h2websocket('/deny'), 'refused');
    eq(await h2websocket('/ws', 'chat'), '200 tag mine', 'a subprotocol the server does not name');
    /* naming another protocol must not get around fetch() */
    for(const protocol of ['ws', 'http', 'raw']) assert(!(await h2websocket('/deny', protocol)).startsWith('200'), protocol);
    assert(seen.length >= 3 && seen.every(line => line.startsWith('GET ')), seen.join());
  },

  async 'an encoded / in a path over HTTP/2'() {
    const echo = serve({ ...options, fetch: req => new Response(req.url) });
    const url = await curl(`--http2 'https://127.0.0.1:${echo.port}/a%2Fb?k%3Dx=1'`);

    assert(url.endsWith('/a%2Fb?k%3Dx=1'), url);
    await echo.stop(true);
  },

  async 'http1: false refuses HTTP/1.x requests and upgrades'() {
    const url = `https://127.0.0.1:${h2only.port}/`;

    eq(await curl(`-d hi -w ' %{http_version}' ${url}`), '{"ip":"127.0.0.1","length":2} 2');
    eq(await curl(`--http1.1 -w '%{http_code}' ${url}`), '000');
    eq(await curl(`--http1.1 --no-alpn -w '%{http_code}' ${url}`), '000');
    eq(await curl(`--http1.1 -w '%{http_code}' -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' ${url}ws`), '000');
  },

  async 'http1: false offers only h2 by ALPN'() {
    const alpn = port => run(`openssl s_client -connect 127.0.0.1:${port} -alpn http/1.1 </dev/null 2>&1 | grep -c 'ALPN protocol: http/1.1'`);

    eq(await alpn(server.port), '1\n');
    eq(await alpn(h2only.port), '0\n');
  },

  async 'http1: false needs tls, in serve() and in fetch()'() {
    let thrown;

    try {
      serve({ port: 0, http1: false, fetch: () => new Response() });
    } catch(e) {
      thrown = e;
    }

    assert(thrown instanceof TypeError, String(thrown));

    const error = await fetch(`http://127.0.0.1:${h2only.port}/`, { http1: false }).then(
      () => null,
      e => e,
    );

    assert(error instanceof TypeError, String(error));
  },

  async 'options above 32 bits reach the listening vhost: cleartext HTTP/2'() {
    for(const extra of [{}, { raw: { protocol: { name: 'raw' } } }]) {
      const plain = serve({ hostname: '127.0.0.1', port: 0, options: LWS_SERVER_OPTION_H2_PRIOR_KNOWLEDGE, fetch: () => new Response('h2c'), ...extra });

      eq(await run(`curl -s -m 5 --http2-prior-knowledge -w ' %{http_version}' http://127.0.0.1:${plain.port}/`), 'h2c 2');
      await plain.stop(true);
    }
  },

  async 'a request body without content-length, small and large, then the next request'() {
    if(!node) return console.log('skipped: no node');

    const script = `
      const c = require('http2').connect('https://127.0.0.1:${server.port}', { rejectUnauthorized: false });
      const send = (method, body) => new Promise(done => {
        const r = c.request({ ':method': method, ':path': '/' }, { endStream: body === null });
        let data = '';
        r.on('data', d => (data += d));
        r.on('close', () => done(JSON.parse(data).length));
        if(body !== null) r.end(body);
      });
      (async () => {
        const got = [];
        for(const [method, body] of [['POST', 'a'.repeat(10)], ['POST', 'a'.repeat(1 << 20)], ['PUT', 'abc'], ['POST', ''], ['POST', null], ['GET', null]]) got.push(await send(method, body));
        process.stdout.write(got.join());
        process.exit(0);
      })();
      setTimeout(() => { process.stdout.write('timeout'); process.exit(0); }, 6000);`;

    eq(await run(`node -e "${script}"`), '10,1048576,3,0,0,0');
  },

  async 'fetch() keeps reusing its HTTP/2 connection, whatever the body'() {
    const peers = [];
    const stream = () => new ReadableStream({ start: c => (c.enqueue('one'), c.close()) });
    const bodies = { text: () => new Response('one'), empty: () => new Response(''), none: () => new Response(null, { status: 204 }), stream: () => new Response(stream()) };
    const reused = serve({
      ...options,
      fetch: (req, s) => {
        peers.push(s.requestIP(req)?.port);
        return bodies[new URL(req.url).pathname.slice(1)]();
      },
    });

    for(const name of ['text', 'text', 'empty', 'none', 'stream', 'text']) {
      const res = await fetch(`https://127.0.0.1:${reused.port}/${name}`, { sslConnection: tlsConnectFlags({ rejectUnauthorized: false }) });

      eq(await res.text(), name == 'empty' || name == 'none' ? '' : 'one');
    }

    eq(peers.length, 6);
    eq(new Set(peers).size, 1);
    await reused.stop(true);
  },

  async 'httpClient() requests sharing one HTTP/2 connection all end'() {
    const peers = [];
    const shared = serve({
      ...options,
      fetch: async (req, s) => {
        const { pathname } = new URL(req.url);

        peers.push(s.requestIP(req)?.port);
        if(pathname == '/slow') await sleep(500);
        return new Response(pathname);
      },
    });
    const adapter = httpClient((req, res) => req.done(res), { error: (req, e) => req.fail(e), done: () => {} });
    const context = createContext({ options: LWS_SERVER_OPTION_DO_SSL_GLOBAL_INIT, port: CONTEXT_PORT_NO_LISTEN, protocols: [{ name: 'http', ...adapter }] });

    /* all at once: the later ones queue on the connection of the first while it is
       being made, for that alpn has to offer http/1.1 too */
    const get = path =>
      new Promise((resolve, reject) => {
        adapter
          .connect(context, `https://127.0.0.1:${shared.port}${path}`, {
            sslConnection: LCCSCF_PIPELINE | tlsConnectFlags({ rejectUnauthorized: false }),
            alpn: 'h2,http/1.1',
            started: req => {
              req.done = res => res.text().then(resolve, reject);
              req.fail = reject;
            },
          })
          .catch(reject);
      });

    eq((await Promise.all(['/slow', '/a', '/b'].map(get))).join(), '/slow,/a,/b');
    eq(peers.length, 3);
    eq(new Set(peers).size, 1);

    context.destroy();
    await shared.stop(true);
  },

  async 'a client that pauses a large response gets all of it'() {
    if(!node) return console.log('skipped: no node');

    const big = new Uint8Array(8 << 20);
    const large = serve({ ...options, fetch: () => new Response(big) });
    const script = `
      const c = require('http2').connect('https://127.0.0.1:${large.port}', { rejectUnauthorized: false });
      const done = text => { process.stdout.write(text); process.exit(0); };
      const r = c.request({ ':path': '/' });
      let n = 0;
      r.on('response', () => { r.pause(); setTimeout(() => r.resume(), 500); });
      r.on('data', d => (n += d.length));
      r.on('end', () => done(String(n)));
      r.on('error', e => done(e.message));
      setTimeout(() => done('timeout after ' + n), 8000);`;

    eq(await run(`node -e "${script}"`), String(big.length));
    await large.stop(true);
  },

  async 'a large fetch() upload to a server that pauses it'() {
    if(!node) return console.log('skipped: no node');

    const port = 17000 + (server.port % 1000);
    const script = `
      const s = require('http2').createSecureServer({ cert: process.env.CERT, key: process.env.KEY });
      s.on('stream', st => {
        let n = 0;
        st.on('data', d => (n += d.length));
        st.on('end', () => { st.respond(); st.end(String(n), () => process.exit(0)); });
        st.pause();
        setTimeout(() => st.resume(), 500);
      });
      s.listen(${port});
      setTimeout(() => process.exit(0), 8000);`;
    const { cert, key } = generateSelfSignedCert({ commonName: 'localhost' });
    const done = run(`CERT="${toString(cert)}" KEY="${toString(key)}" node -e "${script}"`);

    await sleep(1000);

    const res = await fetch(`https://127.0.0.1:${port}/`, { method: 'POST', body: new Uint8Array(8 << 20), http1: false, tls: { rejectUnauthorized: false } });

    eq(await res.text(), String(8 << 20));
    await done;
  },

  async 'fetch() with http1: false takes HTTP/2 or nothing'() {
    const init = { http1: false, method: 'POST', body: 'abc', tls: { rejectUnauthorized: false } };
    const res = await fetch(`https://127.0.0.1:${h2only.port}/`, init);

    eq(await res.text(), '{"ip":"127.0.0.1","length":3}');

    if(!node) return console.log('skipped: no node');

    /* an HTTP/1.1 only server, it must not see the request */
    const port = 18000 + (server.port % 2000);
    const script = `
      const fs = require('fs');
      const s = require('tls').createServer({ cert: process.env.CERT, key: process.env.KEY }, c => c.on('data', () => { process.stdout.write('request'); process.exit(0); }).on('close', () => process.exit(0)));
      s.listen(${port}, () => setTimeout(() => process.exit(0), 10000));`;
    const { cert, key } = generateSelfSignedCert({ commonName: 'localhost' });
    const got = run(`CERT="${toString(cert)}" KEY="${toString(key)}" node -e "${script}"`);

    await sleep(1000);

    const error = await fetch(`https://127.0.0.1:${port}/`, init).then(
      () => null,
      e => e,
    );

    assert(error instanceof TypeError && /negotiate HTTP\/2|alert|SSL routines/.test(error.message), String(error));
    eq(await got, '');
  },
});

std.exit(0);
