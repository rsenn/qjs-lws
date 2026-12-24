/* Bun.serve()'s server.reload() */
import { setTimeout } from 'os';
import { exit } from 'std';
import { tests, assert, assertEquals } from './tinytest.js';
import { serve, Response } from '../../lib/serve.js';
import { fetch } from '../../lib/fetch.js';
import { WebSocket } from '../../lib/websocket.js';

const server = serve({
  port: 0,
  hostname: '127.0.0.1',
  routes: { '/route': () => new Response('route 1') },
  fetch: (req, s) => (s.upgrade(req) ? undefined : new Response('fetch 1')),
  websocket: { message: (ws, data) => ws.send('one ' + data) },
});

const text = async path => (await fetch(`http://127.0.0.1:${server.port}${path}`)).text();

await tests({
  async 'fetch, routes and websocket handlers of open connections change'() {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/`),
      got = [];
    const next = () =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout')), 3000);

        ws.onmessage = e => resolve(got.push(e.data));
      });

    await new Promise(resolve => (ws.onopen = resolve));

    let reply = next();
    ws.send('a');
    await reply;
    assertEquals(await text('/'), 'fetch 1');
    assertEquals(await text('/route'), 'route 1');

    assert(
      server.reload({
        routes: { '/route': () => new Response('route 2') },
        fetch: () => new Response('fetch 2'),
        websocket: { message: (ws, data) => ws.send('two ' + data) },
      }) === server,
    );

    reply = next();
    ws.send('b');
    await reply;
    assertEquals(got.join(), 'one a,two b');
    assertEquals(await text('/'), 'fetch 2');
    assertEquals(await text('/route'), 'route 2');
    ws.close();
  },

  async 'what is not named is kept'() {
    server.reload({});
    assertEquals(await text('/'), 'fetch 2');
  },
});

server.stop();

/* a handler an open() callback sets itself is not overwritten */
const own = serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch: (req, s) => (s.upgrade(req) ? undefined : new Response('x')),
  websocket: { open: ws => (ws.onmessage = e => ws.send('own ' + e.data)) },
});

await tests({
  async 'open() may set ws.onmessage'() {
    const ws = new WebSocket(`ws://127.0.0.1:${own.port}/`);
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 3000);

      ws.onopen = () => ws.send('a');
      ws.onmessage = e => resolve(e.data);
    });

    assertEquals(reply, 'own a');
    ws.close();
  },
});

own.stop();
exit(0);
