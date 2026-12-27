/**
 * Tests lib/fetch.js's `fetch()` against a plain createServer() (not
 * lib/serve.js, to keep this focused on the client side specifically).
 *
 * The root-level tests/test-fetch.js is a separate, non-assertion-based
 * crawl script exercising the HTTP/1.1 vs H2, plain vs TLS matrix; this
 * file is the tinytest-shaped regression coverage TODO.md flagged as
 * missing, focused on request construction correctness rather than
 * protocol-matrix coverage.
 */
import { tests, eq, assert, assertStrictEquals } from './tinytest.js';
import { createServer, toString, LWSMPRO_CALLBACK, LWS_WRITE_HTTP_FINAL, LWS_SERVER_OPTION_ONLY_RAW, LWS_SERVER_OPTION_FALLBACK_TO_APPLY_LISTEN_ACCEPT_CONFIG, generateSelfSignedCert } from 'lws.so';
import { fetch } from '../../lib/fetch.js';
import { URL } from '../../lib/lws/url.js';
import { Request } from '../../lib/lws/request.js';
import { CookieJar } from '../../lib/lws/cookies.js';
import { freePort } from './subprocess-utils.js';
import { serve, Response } from '../../lib/serve.js';
import { Headers } from '../../lib/lws/headers.js';
import * as os from 'os';
import * as std from 'std';

function echoServer(port, handler) {
  return createServer({
    port,
    vhostName: 'localhost',
    mounts: [{ mountpoint: '/', protocol: 'http', originProtocol: LWSMPRO_CALLBACK }],
    protocols: [{ name: 'http', onHttp: handler }],
  });
}

await tests({
  async 'fetch() rejects a method lws cannot send'() {
    for(const method of ['PROPFIND', 'TRACE']) {
      let error;

      await fetch('http://127.0.0.1:9/', { method, h2: false }).catch(e => (error = e));
      eq(String(error), `TypeError: method '${method}' is not supported`);
    }
  },

  async 'fetch() sends the host header of the caller, but not to another origin'() {
    const echo = () => serve({ port: 0, hostname: '127.0.0.1' }, req => {
      const url = new URL(req.url);

      if(url.pathname == '/same') return new Response('', { status: 302, headers: { location: '/seen' } });
      if(url.pathname == '/away') return new Response('', { status: 302, headers: { location: `http://127.0.0.1:${other.port}/seen` } });
      return new Response(req.headers.get('host'));
    });
    const server = echo();
    const other = echo();
    const get = async path => (await fetch(`http://127.0.0.1:${server.port}${path}`, { headers: { host: 'other.example:81' }, h2: false })).text();

    eq(await get('/seen'), 'other.example:81');
    eq(await get('/same'), 'other.example:81');
    eq(await get('/away'), `127.0.0.1:${other.port}`);
    await server.stop(true);
    await other.stop(true);
  },

  async 'fetch() rejects instead of leaving out headers that do not fit'() {
    let seen = 0;
    const server = serve({ port: 0, hostname: '127.0.0.1' }, () => (seen++, new Response('')));
    let error;

    await fetch(`http://127.0.0.1:${server.port}/`, { headers: { 'x-long': 'y'.repeat(40000), 'x-z': 'z' }, h2: false }).catch(e => (error = e));
    eq(String(error), 'TypeError: the request headers do not fit');
    eq(seen, 0);
    await server.stop(true);
  },

  'the jar keeps cookies to their host, path, scheme and time'() {
    const jar = new CookieJar();
    const now = Date.parse('2026-12-27T00:00:00Z');

    jar.store('https://a.example.com/dir/page', ['host=1', 'wide=2; Domain=example.com; Path=/', 'sec=3; Secure; Path=/', 'other=4; Domain=evil.com', 'tld=5; Domain=com', 'short=6; Max-Age=10', 'gone=7; Expires=Thu, 01 Jan 1970 00:00:00 GMT'], now);
    jar.store('http://a.example.com/', ['plain=8; Secure'], now);

    eq(jar.header('https://a.example.com/dir/x', now), 'host=1; short=6; wide=2; sec=3');
    eq(jar.header('https://b.example.com/dir/x', now), 'wide=2');
    eq(jar.header('http://a.example.com/dirx', now), 'wide=2');
    eq(jar.header('https://a.example.com/dir', now + 11000), 'host=1; wide=2; sec=3');
    eq(jar.header('https://evil.com/', now), undefined);
    jar.store('https://a.example.com/', ['wide=; Domain=example.com; Path=/; Max-Age=0'], now);
    eq(jar.header('https://b.example.com/', now), undefined);
  },

  async 'cookies of fetch() stay with their host, also over a redirect'() {
    const serveOne = () =>
      serve({ port: 0, hostname: '127.0.0.1' }, req => {
        const url = new URL(req.url);

        if(url.pathname == '/login') return new Response('', { status: 302, headers: { 'set-cookie': 'sid=secret; Path=/', location: '/seen' } });
        return new Response(req.headers.get('cookie') ?? '-');
      });
    const server = serveOne();
    const one = `http://127.0.0.1:${server.port}`;
    const two = `http://localhost:${server.port}`;
    const headers = { 'x-mine': '1' };
    const get = async url => (await fetch(url, { credentials: 'include', headers, h2: false })).text();

    eq(await get(`${one}/login`), 'sid=secret');
    eq(await get(`${one}/seen`), 'sid=secret');
    eq(await get(`${two}/seen`), '-');
    eq(await (await fetch(`${one}/seen`, { h2: false })).text(), '-');
    eq(JSON.stringify(headers), '{"x-mine":"1"}');
    await server.stop(true);
  },
  async 'every set-cookie of a response is kept'() {
    const server = serve({ port: 0, hostname: '127.0.0.1' }, () => {
      const headers = new Headers();
      headers.append('set-cookie', 'a=1; Path=/');
      headers.append('set-cookie', 'b=2');
      return new Response('', { headers });
    });
    const r = await fetch(`http://127.0.0.1:${server.port}/`, { h2: false });
    eq(JSON.stringify(r.headers.getSetCookie()), JSON.stringify(['a=1; Path=/', 'b=2']));
    await server.stop(true);
  },

  async 'fetch(): GET retrieves status, headers, and body'() {
    const port = freePort();
    const server = echoServer(port, wsi => {
      wsi.respond(200, { 'content-type': 'text/plain', 'x-custom': 'yes', 'content-length': '5' });
      wsi.write('hello', LWS_WRITE_HTTP_FINAL);
    });

    const resp = await fetch(`http://127.0.0.1:${port}/`, { keepAlive: false });

    eq(200, resp.status);
    eq('yes', resp.headers.get('x-custom'));
    eq('hello', await resp.text());

    server.destroy();
  },

  async 'fetch(): a POST sends exactly the Content-Type the caller set (regression: LCCSCF_HTTP_MULTIPART_MIME must not override it)'() {
    // lib/fetch.js used to unconditionally set LCCSCF_HTTP_MULTIPART_MIME
    // for every POST, which made lws auto-prepend its own
    // "multipart/form-data; boundary=..." Content-Type ahead of whatever
    // the caller explicitly asked for, regardless of the actual body.
    const port = freePort();
    let seenContentType;

    const server = echoServer(port, wsi => {
      seenContentType = wsi.headers['content-type'];
      wsi.respond(200, { 'content-length': '2' });
      wsi.write('ok', LWS_WRITE_HTTP_FINAL);
    });

    await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      body: 'foo=bar',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      keepAlive: false,
    });

    eq('application/x-www-form-urlencoded', seenContentType);

    server.destroy();
  },

  async 'fetch(): a POST body arrives at the server byte-for-byte'() {
    const port = freePort();
    const chunks = [];

    const server = createServer({
      port,
      vhostName: 'localhost',
      mounts: [{ mountpoint: '/', protocol: 'http', originProtocol: LWSMPRO_CALLBACK }],
      protocols: [
        {
          name: 'http',
          onHttpBody(wsi, buf) {
            chunks.push(new Uint8Array(buf));
          },
          onHttpBodyCompletion(wsi) {
            wsi.wantWrite(() => {
              wsi.respond(200, { 'content-length': '2' });
              wsi.write('ok', LWS_WRITE_HTTP_FINAL);
              return -1;
            });
          },
        },
      ],
    });

    const body = '0123456789'.repeat(500); // 5000 bytes - larger than one socket read
    const resp = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body, keepAlive: false });

    eq(200, resp.status);

    let total = 0;
    for(const c of chunks) total += c.byteLength;
    const merged = new Uint8Array(total);
    let offset = 0;
    for(const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }

    const received = toString(merged.buffer);
    assert(received.length === body.length, `expected ${body.length} bytes, got ${received.length}`);
    assert(received === body, 'expected the received body to match what was sent, byte for byte');

    server.destroy();
  },

  async 'fetch(): follows a 3xx redirect automatically'() {
    const port = freePort();

    const server = echoServer(port, wsi => {
      if(wsi.uri === '/start') {
        wsi.respond(302, { location: '/final' });
        wsi.write('', LWS_WRITE_HTTP_FINAL);
        return;
      }

      wsi.respond(200, { 'content-type': 'text/plain', 'content-length': '8' });
      wsi.write('final-ok', LWS_WRITE_HTTP_FINAL);
    });

    const resp = await fetch(`http://127.0.0.1:${port}/start`, { keepAlive: false });

    eq(200, resp.status);
    eq('final-ok', await resp.text());

    server.destroy();
  },

  async 'fetch(): concurrent keep-alive requests all resolve against an HTTP/1.0 server that closes after each response'() {
    // The first request leads a pipeline queue; once its HTTP/1.0 response
    // shows the server won't keep the connection, lws must restart the
    // queued requests on connections of their own instead of orphaning them.
    const port = freePort();
    const seen = [];

    const server = createServer({
      port,
      options: LWS_SERVER_OPTION_ONLY_RAW | LWS_SERVER_OPTION_FALLBACK_TO_APPLY_LISTEN_ACCEPT_CONFIG,
      listenAcceptRole: 'raw-skt',
      listenAcceptProtocol: 'http10',
      protocols: [
        {
          name: 'http10',
          onRawRx(wsi, data) {
            const path = /^GET (\S+)/.exec(toString(data))?.[1];
            seen.push(path);
            wsi.write(`HTTP/1.0 200 OK\r\ncontent-length: ${path.length}\r\n\r\n${path}`);
            os.setTimeout(() => wsi.close(), 20);
          },
        },
      ],
    });

    const paths = ['/a', '/bb', '/ccc', '/dddd'];
    const resps = await Promise.all(paths.map(p => fetch(`http://127.0.0.1:${port}${p}`, { h2: false })));

    eq('200,200,200,200', resps.map(r => r.status).join());
    eq(paths.join(), (await Promise.all(resps.map(r => r.text()))).join());
    eq(paths.join(), [...seen].sort((a, b) => a.length - b.length).join());

    server.destroy();
  },

  async 'fetch(): a lowercase or undefined method is sent, and the request settles'() {
    const port = freePort();
    const seen = [];
    const server = echoServer(port, wsi => {
      seen.push(wsi.method);
      wsi.respond(200, { 'content-length': '2' });
      wsi.write('ok', LWS_WRITE_HTTP_FINAL);
    });
    const url = `http://127.0.0.1:${port}/`;
    const within = p => Promise.race([p, new Promise((_, reject) => os.setTimeout(() => reject(new Error('did not settle')), 3000))]);

    for(const init of [{ method: 'get' }, { method: undefined }]) await within(fetch(url, { ...init, keepAlive: false }));
    await within(fetch(new Request(url, { method: 'PUT', body: 'x' }), { method: undefined, keepAlive: false }));

    eq('GET,GET,PUT', seen.join());
    server.destroy();
  },

  async 'fetch(): a content-length of the caller does not override the length of the body'() {
    const port = freePort();
    const seen = [];
    const server = createServer({
      port,
      vhostName: 'localhost',
      mounts: [{ mountpoint: '/', protocol: 'http', originProtocol: LWSMPRO_CALLBACK }],
      protocols: [
        {
          name: 'http',
          onHttp(wsi) {
            seen.push(wsi.headers['content-length'] ?? 'none');
          },
          onHttpBody() {},
          onHttpBodyCompletion(wsi) {
            wsi.respond(200, { 'content-length': '2' });
            wsi.write('ok', LWS_WRITE_HTTP_FINAL);
          },
        },
      ],
    });

    const r = await Promise.race([
      fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: 'abc', headers: { 'content-length': '10' }, keepAlive: false }),
      new Promise((_, reject) => os.setTimeout(() => reject(new Error('did not settle')), 3000)),
    ]);

    eq(200, r.status);
    eq('3', seen.join());
    server.destroy();
  },

  async 'fetch(): a body without a method is a TypeError'() {
    for(const init of [{ body: 'zz' }, { method: 'get', body: 'zz' }, { method: 'HEAD', body: 'zz' }]) {
      let error;
      await Promise.race([fetch('http://127.0.0.1:1/', init), new Promise((_, reject) => os.setTimeout(() => reject(new Error('did not settle')), 3000))]).catch(e => (error = e));
      assert(error instanceof TypeError && /body/.test(error.message), String(error?.message));
    }
  },

  async 'fetch(): h2 with a node http2 server, which drops a client that acknowledges its settings twice'() {
    if(os.exec(['sh', '-c', 'command -v node >/dev/null'])) return console.log('skipped: no node');

    const { cert, key } = generateSelfSignedCert({ commonName: 'localhost' });
    const port = freePort(),
      dir = `/tmp/qjslws-h2-${port}`;
    const save = (path, data) => {
      const f = std.open(path, 'w');
      f.write(data, 0, data.byteLength);
      f.close();
    };

    os.mkdir(dir);
    save(dir + '/cert.pem', cert);
    save(dir + '/key.pem', key);

    const script = `const fs = require('fs');
      require('http2').createSecureServer({ cert: fs.readFileSync('${dir}/cert.pem'), key: fs.readFileSync('${dir}/key.pem') }, (req, res) => res.end('from node ' + req.httpVersion))
        .listen(${port}, '127.0.0.1');
      setTimeout(() => process.exit(), 8000);`;
    const pid = os.exec(['node', '-e', script], { block: false });

    await new Promise(resolve => os.setTimeout(resolve, 700));

    const response = await fetch(`https://127.0.0.1:${port}/`, { tls: { rejectUnauthorized: false } });

    eq('from node 2.0', await response.text());
    os.kill(pid, os.SIGTERM);
    os.waitpid(pid, 0);
    for(const name of ['/cert.pem', '/key.pem', '']) os.remove(dir + name);
  },
});

// fetch() keeps a lazily-created LWSContext singleton alive for the life
// of the process (shared across calls by design) - unlike every other
// suite here, nothing in this file ever destroys it, so the event loop
// would otherwise never drain on its own.
std.exit(0);
