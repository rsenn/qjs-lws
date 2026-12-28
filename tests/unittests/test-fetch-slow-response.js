/**
 * A response that starts later than the 15 s lws waits by default still reaches
 * fetch(), over HTTP/1.1 and HTTP/2. T5 of doc/js/fetch-connections.md.
 */
import { exit } from 'std';
import { setTimeout } from 'os';
import { assertEquals } from './tinytest.js';
import { serve, Response } from '../../lib/serve.js';
import { fetch } from '../../lib/fetch.js';
import { tlsConnectFlags } from '../../lib/lws/tls.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const handler = async () => {
  await sleep(17000);
  return new Response('ok');
};
const allow = tlsConnectFlags({ rejectUnauthorized: false });
const plain = serve({ port: 0, hostname: '127.0.0.1', fetch: handler });
const tls = serve({ port: 0, hostname: '127.0.0.1', tls: true, fetch: handler });
const get = (url, extra) => fetch(url, extra).then(r => r.text(), e => e.message);

const [h1, h2] = await Promise.all([get(`http://127.0.0.1:${plain.port}/`), get(`https://127.0.0.1:${tls.port}/`, { sslConnection: allow })]);

assertEquals('ok', h1, 'http/1.1');
assertEquals('ok', h2, 'h2');

plain.stop();
tls.stop();
exit(0);
