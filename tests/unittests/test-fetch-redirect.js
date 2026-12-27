/**
 * Redirects of fetch() and of a bare httpClient(), against serve(), which
 * closes the connection after each answer. See doc/js/fetch-connections.md.
 */
import { exit } from 'std';
import { setTimeout } from 'os';
import { assert, assertEquals } from './tinytest.js';
import { serve, Response } from '../../lib/serve.js';
import { fetch } from '../../lib/fetch.js';
import createContext from '../../lib/lws/context.js';
import { httpClient } from '../../lib/lws/protocols.js';
import { tlsConnectFlags } from '../../lib/lws/tls.js';
import { URL } from '../../lib/lws/url.js';

const hits = [];
const handler = async req => {
  const { pathname, searchParams } = new URL(req.url);
  const body = await req.text();

  hits.push(req.method + ' ' + pathname);

  if(pathname == '/r') return new Response('', { status: +searchParams.get('s'), headers: { location: searchParams.get('to') } });

  return new Response(JSON.stringify({ method: req.method, body, auth: req.headers.get('authorization'), host: req.headers.get('host') }));
};
const server = serve({ port: 0, hostname: '127.0.0.1', fetch: handler });
const secure = serve({ port: 0, hostname: '127.0.0.1', tls: true, fetch: handler });
const base = `http://127.0.0.1:${server.port}`,
  tlsBase = `https://127.0.0.1:${secure.port}`;
const redirect = (s, to) => `/r?s=${s}&to=${encodeURIComponent(to)}`;
const allow = tlsConnectFlags({ rejectUnauthorized: false });

for(const [s, method, after] of [[301, 'POST', 'GET'], [302, 'PUT', 'PUT'], [303, 'PUT', 'GET'], [307, 'POST', 'POST'], [308, 'PATCH', 'PATCH']]) {
  hits.length = 0;
  const seen = await (await fetch(base + redirect(s, '/x'), { method, body: 'abc' })).json();

  assertEquals(after, seen.method, `${s} ${method}`);
  assertEquals(after == 'GET' ? '' : 'abc', seen.body, `${s} ${method} body`);
  assertEquals(`${method} /r,${after} /x`, hits.join(), `${s} ${method} requests`);
}

/* to https, another origin, over h2 and over http/1.1: the credentials stay behind */
for(const extra of [{}, { h2: false }]) {
  const res = await fetch(base + redirect(307, tlsBase + '/x'), { method: 'POST', body: 'abc', headers: { authorization: 'secret' }, sslConnection: allow, ...extra });
  const seen = await res.json();

  assertEquals('abc', seen.body, 'body to https');
  assertEquals(null, seen.auth, 'credentials to another origin');
  assertEquals(tlsBase + '/x', res.url, 'url of the response');
}

await fetch(base + redirect(302, '/x'), { redirect: 'error' }).then(
  () => assert(false, "redirect: 'error' resolved"),
  e => assertEquals('TypeError', e.name),
);
assertEquals(302, (await fetch(base + redirect(302, '/x'), { redirect: 'manual' })).status, 'manual');

/* httpClient() without fetch() */
const got = await new Promise((resolve, reject) => {
  const adapter = httpClient((req, resp) => resp.text().then(text => resolve({ text, status: resp.status }), reject), { error: (req, e) => reject(e) });
  const ctx = createContext({ protocols: [{ name: 'http', ...adapter }] });

  adapter.connect(ctx, base + redirect(307, '/x'), { method: 'POST', body: 'raw', headers: { authorization: 'k' } });
});

assertEquals(200, got.status, 'httpClient status');
assertEquals(JSON.stringify({ method: 'POST', body: 'raw', auth: 'k', host: `127.0.0.1:${server.port}` }), got.text, 'httpClient follows with method, body and headers');

/* what names the first server, or proves who asks it, does not reach another one */
const other = serve({ port: 0, hostname: '127.0.0.1', fetch: handler });
const elsewhere = await new Promise((resolve, reject) => {
  const adapter = httpClient((req, resp) => resp.text().then(text => resolve(JSON.parse(text)), reject), { error: (req, e) => reject(e) });
  const ctx = createContext({ protocols: [{ name: 'http', ...adapter }] });

  adapter.connect(ctx, base + redirect(307, `http://127.0.0.1:${other.port}/x`), { host: `127.0.0.1:${server.port}`, authUsername: 'user', authPassword: 'pw' });
});

assertEquals(null, elsewhere.auth, 'authUsername/authPassword to another origin');
assertEquals(`127.0.0.1:${other.port}`, elsewhere.host, 'the host option to another origin');
other.stop();

console.log('redirects followed');
server.stop();
secure.stop();
setTimeout(() => exit(0), 0);
