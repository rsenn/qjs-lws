/* clients verify the server certificate unless told not to: fetch(), WebSocket
   and WebSocketStream against a self signed server.
   Run: qjsm tests/unittests/test-tls-verify.js */
import { tests, eq } from './tinytest.js';
import { serve, Response } from '../../lib/serve.js';
import { fetch } from '../../lib/fetch.js';
import { WebSocket } from '../../lib/websocket.js';
import { WebSocketStream } from '../../lib/websocketstream.js';
import { generateSelfSignedCert } from '../../lib/lws/tls.js';
import { LWS_SERVER_OPTION_DO_SSL_GLOBAL_INIT } from 'lws.so';
import * as os from 'os';
import * as std from 'std';

const { cert, key } = generateSelfSignedCert({ commonName: 'localhost' });
const options = {
  hostname: '127.0.0.1',
  port: 0,
  tls: { cert, key },
  websocket: { open: ws => ws.send('hi'), message() {} },
  fetch: (req, s) => (s.upgrade(req) ? undefined : new Response('hello')),
};
const server = serve(options);
const plain = serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('', { status: 302, headers: { location: `https://localhost:${server.port}/` } }) });

const https = `https://localhost:${server.port}/`;
const wss = `wss://localhost:${server.port}/ws`;
const insecure = { rejectUnauthorized: false };

const within = promise => Promise.race([promise, new Promise((_, reject) => os.setTimeout(() => reject(new Error('timeout')), 5000))]);

/* the status and body, or how it failed */
const get = (url, init) =>
  within(fetch(url, init).then(async res => `${res.status} ${await res.text()}`)).then(
    s => s,
    e => `${e.name}: ${e.message}`,
  );

const socket = tls =>
  within(
    new Promise(resolve => {
      const ws = new WebSocket(wss, { tls }),
        log = [];

      ws.onerror = () => log.push('error');
      ws.onmessage = e => (log.push(e.data), ws.close());
      ws.onclose = e => resolve([...log, e.code].join());
    }),
  );

const stream = tls =>
  within(
    (async () => {
      const ws = new WebSocketStream(wss, { tls });
      const { readable } = await ws.opened;
      const { value } = await readable.getReader().read();

      ws.close();
      return value;
    })(),
  ).then(
    s => s,
    () => 'failed',
  );

const refused = 'TypeError: tls: self-signed certificate';

await tests({
  async 'fetch() refuses a self signed certificate unless told not to'() {
    eq(await get(https), refused);
    eq(await get(https, { tls: insecure }), '200 hello');
    /* the pooled connection of the request before must not serve this one */
    eq(await get(https), refused);
    eq(await get(https, { tls: { ca: cert } }), '200 hello');
  },

  async 'generateSelfSignedCert() writes every name of altNames'() {
    const both = generateSelfSignedCert({ commonName: 'localhost', altNames: ['localhost', '127.0.0.1'] });
    const named = serve({ ...options, tls: both });

    for(const host of ['localhost', '127.0.0.1']) eq(await get(`https://${host}:${named.port}/`, { tls: { ca: both.cert } }), '200 hello', host);
    await named.stop(true);
  },

  async 'a redirect keeps the tls options of the request'() {
    const url = `http://127.0.0.1:${plain.port}/`;

    eq(await get(url), refused);
    eq(await get(url, { tls: insecure }), '200 hello');
    eq(await get(url, { tls: { ca: cert } }), '200 hello');
  },

  async 'WebSocket verifies, and takes rejectUnauthorized and ca'() {
    eq(await socket(), 'error,1006');
    eq(await socket(insecure), 'hi,1000');
    eq(await socket(), 'error,1006');
    eq(await socket({ ca: cert }), 'hi,1000');
  },

  async 'WebSocket takes the context option it sets itself'() {
    eq(await new Promise(resolve => {
      const ws = new WebSocket(wss, { options: LWS_SERVER_OPTION_DO_SSL_GLOBAL_INIT, tls: { ca: cert } });

      ws.onmessage = () => ws.close();
      ws.onclose = e => resolve(e.code);
    }), 1000);
  },

  async 'WebSocketStream verifies, and takes rejectUnauthorized and ca'() {
    eq(await stream(), 'failed');
    eq(await stream(insecure), 'hi');
    eq(await stream({ ca: cert }), 'hi');
  },
});

std.exit(0);
