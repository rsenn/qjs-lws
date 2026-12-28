/**
 * Each fetch() on a reused connection has the headers of its own response,
 * over HTTP/2 and HTTP/1.1, and goes out over the protocol asked for. See doc/js/fetch-connections.md.
 */
import { exit, getenv, open } from 'std';
import { mkdir, remove } from 'os';
import { LWS_SERVER_OPTION_DO_SSL_GLOBAL_INIT, LWSMPRO_FILE } from 'lws.so';
import { assertEquals } from './tinytest.js';
import { createContext } from '../../lib/lws/context.js';
import { fetch } from '../../lib/fetch.js';
import { generateSelfSignedCert, tlsConnectFlags } from '../../lib/lws/tls.js';

/* the certificate is self-signed: a `tls` option would take each request out of the shared context */
const allow = tlsConnectFlags({ rejectUnauthorized: false });
const { cert, key } = generateSelfSignedCert({ commonName: '127.0.0.1' });

/* one file per request: each response differs in content-type and body */
const files = { 'a.txt': 'text/plain', 'b.html': 'text/html', 'c.css': 'text/css' };
const dir = `${getenv('TMPDIR') ?? '/tmp'}/test-fetch-reuse-${Date.now()}`;

mkdir(dir);

for(const name in files) {
  const f = open(`${dir}/${name}`, 'w');

  f.puts(`body of ${name}`);
  f.close();
}

async function check(name, port, extra) {
  const fds = [];
  const ctx = createContext({
    port,
    vhostName: 'localhost',
    tls: { cert, key },
    options: LWS_SERVER_OPTION_DO_SSL_GLOBAL_INIT,
    mounts: [{ mountpoint: '/', origin: dir, def: 'a.txt', originProtocol: LWSMPRO_FILE }],
    protocols: [
      {
        name: 'http',
        onFilterHttpConnection(wsi) {
          fds.push(wsi.network.fd);
        },
      },
    ],
  });

  for(const file in files) {
    const r = await fetch(`https://127.0.0.1:${port}/${file}`, { sslConnection: allow, ...extra });

    assertEquals(files[file], r.headers.get('content-type'), `${name}: content-type of ${file}`);
    assertEquals(`body of ${file}`, await r.text(), `${name}: body of ${file}`);
  }

  assertEquals(Object.keys(files).length, fds.length, `${name}: requests seen`);
  assertEquals(1, new Set(fds).size, `${name}: connections used, fds ${fds}`);
  ctx.destroy();
}

/* h2: false after h2 requests, also from a lane that served another origin in between */
async function checkProtocol(port) {
  const seen = [];
  const ctx = createContext({
    port,
    vhostName: 'localhost',
    tls: { cert, key },
    options: LWS_SERVER_OPTION_DO_SSL_GLOBAL_INIT,
    mounts: [{ mountpoint: '/', origin: dir, def: 'a.txt', originProtocol: LWSMPRO_FILE }],
    protocols: [
      {
        name: 'http',
        onFilterHttpConnection(wsi) {
          seen.push(wsi.h2 ? 'h2' : 'http/1.1');
        },
      },
    ],
  });

  for(const [host, extra] of [['127.0.0.1'], ['localhost'], ['127.0.0.1', { h2: false }], ['127.0.0.1']]) {
    const r = await fetch(`https://${host}:${port}/a.txt`, { sslConnection: allow, ...extra });

    assertEquals('body of a.txt', await r.text(), `body from ${host}`);
  }

  assertEquals('h2 h2 http/1.1 h2', seen.join(' '), 'protocol of each request');
  ctx.destroy();
}

await checkProtocol(30773);
await check('h2', 30771, {});
await check('http/1.1', 30772, { alpn: 'http/1.1' });

for(const file in files) remove(`${dir}/${file}`);
remove(dir);
exit(0);
