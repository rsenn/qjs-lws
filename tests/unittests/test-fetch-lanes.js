/**
 * Concurrent fetch() calls to one origin over TLS, HTTP/2 and HTTP/1.1: none
 * waits for or ends the response before it. See doc/js/fetch-connections.md.
 */
import { exit } from 'std';
import { setTimeout } from 'os';
import { assert, assertEquals } from './tinytest.js';
import { serve, Response } from '../../lib/serve.js';
import { fetch } from '../../lib/fetch.js';
import { tlsConnectFlags } from '../../lib/lws/tls.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const handler = async req => {
  if(req.url.endsWith('/slow')) await sleep(1500);
  return new Response('ok');
};
const options = { port: 0, hostname: '127.0.0.1', tls: true, fetch: handler };

async function check(name, extra) {
  const server = serve({ ...options });
  const url = `https://127.0.0.1:${server.port}`;
  /* the certificate is self-signed: a `tls` option would take each request out of the shared context */
  const get = path => fetch(url + path, { sslConnection: allow, ...extra }).then(r => r.text());

  const slow = get('/slow'),
    at = Date.now();

  assertEquals('ok,ok,ok', (await Promise.all([get('/a'), get('/b'), get('/c')])).join(), name + ': bodies');
  assert(Date.now() - at < 1000, name + ': a request waited for the slow response');
  assertEquals('ok', await slow, name + ': slow body');

  server.stop();
}

const allow = tlsConnectFlags({ rejectUnauthorized: false });

await check('h2', {});
await check('http/1.1', { alpn: 'http/1.1' });
exit(0);
