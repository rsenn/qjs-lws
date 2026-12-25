/* serve()'s server.closeIdleConnections(): only kept-alive connections between two requests.
   Run: qjsm tests/unittests/test-serve-close-idle.js */
import { tests, assert, eq } from './tinytest.js';
import { serve, Response } from '../../lib/serve.js';
import { connect } from '../../lib/connect.js';
import { URL } from '../../lib/lws/url.js';
import { WebSocket } from '../../lib/websocket.js';
import { LWSMPRO_FILE } from 'lws.so';
import * as os from 'os';
import * as std from 'std';

const sleep = ms => new Promise(r => os.setTimeout(r, ms));
const until = async (fn, ms = 3000) => {
  for(let t = 0; t < ms && !fn(); t += 20) await sleep(20);
  return !!fn();
};
const text = b => String.fromCharCode(...new Uint8Array(b));
const big = 'y'.repeat(8 << 20);
let release;

const server = serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(req, s) {
    if(s.upgrade(req)) return;
    return handle(req);
  },
  websocket: { message: (ws, d) => ws.send(d) },
});

async function handle(req) {
  const path = new URL(req.url).pathname;

  if(path == '/slow') await new Promise(r => (release = r));
  if(path == '/big') return new Response(big);
  if(path == '/empty') return new Response(null, { status: 204 });
  return new Response('ok');
}

async function client(path) {
  const c = { got: '', closed: false, get: path => c.socket.write(`GET ${path} HTTP/1.1\r\nhost: x\r\n\r\n`) };

  c.socket = await connect({ hostname: '127.0.0.1', port: server.port, socket: { data: (s, b) => ((c.got += text(b)), c.onData?.()), close: () => (c.closed = true) } });
  if(path) c.get(path);
  return c;
}

await tests({
  async 'a connection waiting for its next request is closed'() {
    for(const [path, end] of [['/', 'ok'], ['/empty', '\r\n\r\n']]) {
      const c = await client(path);

      assert(await until(() => c.got.endsWith(end)), c.got);
      await sleep(100);
      eq(server.closeIdleConnections(), 1);
      assert(await until(() => c.closed), 'not closed: ' + path);
      eq(server.closeIdleConnections(), 0);
    }
  },

  async 'a request being handled is not idle, the second one neither'() {
    const c = await client('/');

    await until(() => c.got.endsWith('ok'));
    c.get('/slow');
    assert(await until(() => release), 'no second request');
    eq(server.closeIdleConnections(), 0);
    release();
    assert(await until(() => c.got.endsWith('ok') && c.got.split('HTTP/1.1').length == 3), c.got);
    await sleep(100);
    eq(server.closeIdleConnections(), 1);
  },

  async 'a connection with the request body still to come is not idle'() {
    const c = await client();

    c.socket.write('POST / HTTP/1.1\r\nhost: x\r\ncontent-length: 10\r\n\r\n');
    assert(await until(() => c.got.endsWith('ok')), c.got);
    await sleep(100);
    eq(server.closeIdleConnections(), 0);
    c.socket.write('0123456789');
    await sleep(100);
    eq(server.closeIdleConnections(), 1);
  },

  async 'a pipelined request behind an answered one is not idle'() {
    release = undefined;

    const c = await client();

    c.socket.write('GET / HTTP/1.1\r\nhost: x\r\n\r\nGET /slow HTTP/1.1\r\nhost: x\r\n\r\n');
    assert(await until(() => release), 'no second request');
    eq(server.closeIdleConnections(), 0);
    release();
    assert(await until(() => c.got.split('HTTP/1.1').length == 3 && c.got.endsWith('ok')), c.got);
    await sleep(100);
    eq(server.closeIdleConnections(), 1);
  },

  async 'a response still being sent arrives whole'() {
    const c = await client();

    /* closes at every chunk: not once before the last byte */
    c.onData = () => server.closeIdleConnections();
    c.get('/big');
    await until(() => c.got.length > 0);
    server.closeIdleConnections();
    assert(await until(() => c.got.length > big.length, 10000), `got ${c.got.length}`);
    server.closeIdleConnections();
    await sleep(100);
    eq(c.got.slice(c.got.indexOf('\r\n\r\n') + 4).length, big.length);
  },

  async 'a served file leaves the connection idle, the next request on it does not'() {
    const dir = `/tmp/qjs-lws-close-idle-${os.getpid()}`;

    os.mkdir(dir);

    const f = std.open(dir + '/f.txt', 'w');

    f.puts('file-body');
    f.close();

    const files = serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('no'), mounts: [{ mountpoint: '/', origin: dir, originProtocol: LWSMPRO_FILE }] });
    const c = { got: '', closed: false };

    c.socket = await connect({ hostname: '127.0.0.1', port: files.port, socket: { data: (s, b) => (c.got += text(b)), close: () => (c.closed = true) } });
    for(let i = 1; i <= 2; i++) {
      c.socket.write('GET /f.txt HTTP/1.1\r\nhost: x\r\n\r\n');
      assert(await until(() => c.got.split('file-body').length == i + 1), c.got);
    }
    const g = std.open(dir + '/big.txt', 'w');

    g.puts(big);
    g.close();
    c.got = '';
    c.socket.write('GET /big.txt HTTP/1.1\r\nhost: x\r\n\r\n');
    await until(() => c.got.length > 0);
    eq(files.closeIdleConnections(), 0);
    assert(await until(() => c.got.length > big.length, 10000), `got ${c.got.length}`);
    await sleep(100);
    eq(files.closeIdleConnections(), 1);
    assert(await until(() => c.closed), 'not closed');
    os.remove(dir + '/big.txt');
    os.remove(dir + '/f.txt');
    os.remove(dir);
    files.stop();
  },

  async 'a WebSocket is not idle'() {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    let got;

    ws.onmessage = e => (got = e.data);
    await new Promise(r => (ws.onopen = r));
    eq(server.closeIdleConnections(), 0);
    ws.send('hi');
    assert(await until(() => got == 'hi'), 'websocket died');
    ws.close();
  },
});

std.exit(0);
