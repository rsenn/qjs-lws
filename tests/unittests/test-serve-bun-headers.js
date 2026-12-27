/**
 * Default response headers of serve(), the way Bun sends them: the content
 * type of a body it can tell the type of is added at send time, Response.json
 * has no space before the charset, and any amount of headers goes out.
 */
import { setTimeout } from 'os';
import { connect } from '../../lib/connect.js';
import { exit } from 'std';
import { assertEquals } from './tinytest.js';
import { serve, Response } from '../../lib/serve.js';
import { fetch } from '../../lib/fetch.js';
import { URL } from '../../lib/lws/url.js';
import { App } from '../../lib/lws/app.js';
import { freePort } from './subprocess-utils.js';

const many = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`x-h-${i}`, 'v'.repeat(100)]));

const server = serve({ port: 0, hostname: '127.0.0.1' }, req => {
  const p = new URL(req.url, 'http://x').pathname;
  if(p == '/json') return Response.json({ a: 1 });
  if(p == '/bytes') return new Response(new Uint8Array([104, 105]));
  if(p == '/none') return new Response(null, { status: 204 });
  if(p == '/many') return new Response('ok', { headers: many });
  return new Response('hello');
});

const get = async path => fetch(`http://127.0.0.1:${server.port}${path}`, { h2: false });

let r = await get('/');
assertEquals('text/plain;charset=utf-8', r.headers.get('content-type'), 'string body');
assertEquals('hello', await r.text(), 'string body text');
assertEquals(true, /GMT$/.test(r.headers.get('date') ?? ''), 'Date header');

r = await get('/bytes');
assertEquals('application/octet-stream', r.headers.get('content-type'), 'bytes body');

r = await get('/json');
assertEquals('application/json;charset=utf-8', r.headers.get('content-type'), 'Response.json');

r = await get('/none');
assertEquals(204, r.status, '204 status');
assertEquals(null, r.headers.get('content-length'), '204 has no content-length');

r = await get('/many');
assertEquals('ok', await r.text(), 'many headers body');

/* an error of a handler reaches the client only with development: true */
for(const development of [false, true]) {
  const failing = serve({ port: 0, hostname: '127.0.0.1', development }, async () => {
    throw new Error('secret-detail');
  });
  r = await fetch(`http://127.0.0.1:${failing.port}/`, { h2: false });
  assertEquals(500, r.status, 'serve() error status');
  assertEquals(development, (await r.text()).includes('test-serve-bun-headers'), `serve() error body, development: ${development}`);
  failing.stop();
}

/* App answers a failing route without the stack */
const port = freePort();
const app = new App();
app.get('/', () => {
  throw new Error('secret-detail');
});
const appContext = app.listen({ port, vhostName: 'localhost' });
r = await fetch(`http://127.0.0.1:${port}/`, { h2: false });
assertEquals(500, r.status, 'App error status');
assertEquals('Internal Server Error', await r.text(), 'App error body');
appContext.destroy();

/* a handler that throws without being async is answered too */
const sync = serve({ port: 0, hostname: '127.0.0.1' }, () => {
  throw new Error('sync');
});
r = await fetch(`http://127.0.0.1:${sync.port}/`, { h2: false });
assertEquals(500, r.status, 'sync throw status');
sync.stop();

/* request.headers holds what the client sent, without lws's uri-args */
const query = serve({ port: 0, hostname: '127.0.0.1' }, req => Response.json({ keys: [...req.headers.keys()], url: req.url }));
r = await (await fetch(`http://127.0.0.1:${query.port}/q?c=d`, { h2: false })).json();
assertEquals(false, r.keys.includes('uri-args'), 'no uri-args header');
assertEquals(true, r.url.endsWith('/q?c=d'), 'query kept in the url');
query.stop();

/* a chunked body over maxRequestBodySize is answered 413 */
const limited = serve({ port: 0, hostname: '127.0.0.1', maxRequestBodySize: 1000 }, async req => new Response(await req.text()));
let reply = '';
const raw = await connect({ hostname: '127.0.0.1', port: limited.port, socket: { data: (s, b) => (reply += String.fromCharCode(...b)) } });
raw.write('POST / HTTP/1.1\r\nhost: x\r\ntransfer-encoding: chunked\r\n\r\n1388\r\n' + 'x'.repeat(5000) + '\r\n0\r\n\r\n');
await new Promise(resolve => setTimeout(resolve, 500));
assertEquals('HTTP/1.1 413', reply.slice(0, 12), 'chunked over the limit');
raw.end();
limited.stop();

/* HEAD on a GET route of an App: the headers, no body */
const headPort = freePort();
const headApp = new App();
headApp.get('/', (req, res) => res.type('text/plain').end('the-body'));
const headContext = headApp.listen({ port: headPort, vhostName: 'localhost' });
let head = '';
const probe = await connect({ hostname: '127.0.0.1', port: headPort, socket: { data: (s, b) => (head += String.fromCharCode(...b)) } });
probe.write('HEAD / HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n');
await new Promise(resolve => setTimeout(resolve, 500));
assertEquals('HTTP/1.1 200', head.slice(0, 12), 'HEAD status');
assertEquals(false, head.includes('the-body'), 'HEAD has no body');
probe.end();
headContext.destroy();

/* file uploads through request.formData() */
const upload = serve({ port: 0, hostname: '127.0.0.1' }, async req => {
  const form = await req.formData();
  return new Response(form.get('a') + ':' + (await form.get('f').text()));
});
r = await fetch(`http://127.0.0.1:${upload.port}/`, {
  method: 'POST',
  headers: { 'content-type': 'multipart/form-data; boundary=XX' },
  body: '--XX\r\ncontent-disposition: form-data; name="a"\r\n\r\n1\r\n--XX\r\ncontent-disposition: form-data; name="f"; filename="x"\r\n\r\nhi\r\n--XX--\r\n',
  h2: false,
});
assertEquals('1:hi', await r.text(), 'multipart through serve()');
upload.stop();

/* a repeated response header keeps both values, set-cookie each its own */
const repeated = serve({ port: 0, hostname: '127.0.0.1' }, () => new Response('x', { headers: [['x-m', '1'], ['x-m', '2'], ['set-cookie', 'a=1'], ['set-cookie', 'b=2']] }));
r = await fetch(`http://127.0.0.1:${repeated.port}/`, { h2: false });
assertEquals('1, 2', r.headers.get('x-m'), 'repeated header');
assertEquals('a=1|b=2', r.headers.getSetCookie().join('|'), 'repeated set-cookie');
repeated.stop();

/* fetch() asks for no caching only when the caller does */
const cache = serve({ port: 0, hostname: '127.0.0.1' }, req => new Response(String(req.headers.get('cache-control')) + ',' + String(req.headers.get('pragma'))));
r = await fetch(`http://127.0.0.1:${cache.port}/`, { h2: false });
assertEquals('null,null', await r.text(), 'no cache headers of its own');
cache.stop();

/* a url of several kilobytes is sent */
const long = serve({ port: 0, hostname: '127.0.0.1', maxHttpHeaderData: 32768 }, req => new Response(String(req.url.length)));
r = await fetch(`http://127.0.0.1:${long.port}/x?` + 'q'.repeat(8000), { h2: false });
assertEquals(true, +(await r.text()) > 8000, 'long url');
long.stop();

/* the statusText of the Response is on the status line, and fetch() reads it */
const phrase = serve({ port: 0, hostname: '127.0.0.1' }, req => new Response('x', req.url.endsWith('/own') ? { status: 299, statusText: 'Custom Thing' } : { status: 201 }));
r = await fetch(`http://127.0.0.1:${phrase.port}/own`, { h2: false });
assertEquals('299 Custom Thing', r.status + ' ' + r.statusText, 'own status text');
r = await fetch(`http://127.0.0.1:${phrase.port}/`, { h2: false });
assertEquals('201 Created', r.status + ' ' + r.statusText, 'standard status text');
phrase.stop();

/* fetch() decompresses gzip and deflate, doc/js/fetch-decompression.md */
const plain = 'hello gzip '.repeat(3);
const encoded = {
  gzip: [31, 139, 8, 0, 0, 0, 0, 0, 2, 255, 203, 72, 205, 201, 201, 87, 72, 175, 202, 44, 80, 200, 192, 202, 4, 0, 34, 193, 31, 10, 33, 0, 0, 0],
  deflate: [120, 156, 203, 72, 205, 201, 201, 87, 72, 175, 202, 44, 80, 200, 192, 202, 4, 0, 210, 126, 12, 43],
  raw: [203, 72, 205, 201, 201, 87, 72, 175, 202, 44, 80, 200, 192, 202, 4, 0],
};
const zipped = serve({ port: 0, hostname: '127.0.0.1' }, req => {
  const name = new URL(req.url).pathname.slice(1);
  if(name == 'accept') return new Response(req.headers.get('accept-encoding'));
  const bytes = new Uint8Array(name == 'cut' ? encoded.gzip.slice(0, 12) : name == 'twice' ? [...encoded.gzip, ...encoded.gzip] : encoded[name]);
  return new Response(bytes, { headers: { 'content-encoding': name == 'raw' || name == 'deflate' ? 'deflate' : 'gzip' } });
});
const zget = (name, options) => fetch(`http://127.0.0.1:${zipped.port}/${name}`, { h2: false, ...options });
assertEquals('gzip, deflate', await (await zget('accept')).text(), 'accept-encoding');
for(const name of ['gzip', 'deflate', 'raw']) assertEquals(plain, await (await zget(name)).text(), name);
assertEquals(plain + plain, await (await zget('twice')).text(), 'two gzip members');
assertEquals(encoded.gzip.length, (await (await zget('gzip', { decompress: false })).arrayBuffer()).byteLength, 'decompress: false');
let cut;
await (await zget('cut')).text().catch(e => (cut = e));
assertEquals(true, cut instanceof TypeError, 'a cut off body');
encoded.big = [31, 139, 8, 0, 0, 0, 0, 0, 2, 255, 237, 193, 49, 1, 0, 0, 0, 194, 160, 172, 235, 95, 194, 26, 30, 64, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 175, 6, 135, 250, 226, 27, 160, 134, 1, 0];
const big = await (await zget('big')).text();
assertEquals('100000,true', [big.length, /^a+$/.test(big)].join(), 'a body larger than one inflate chunk');
zipped.stop();

console.log('5 tests succeeded.');
server.stop();
exit(0);
