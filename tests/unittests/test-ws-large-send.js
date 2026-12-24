/* websocket messages over the 2 MiB lws keeps unsent arrive whole, both ways */
import { setTimeout, clearTimeout } from 'os';
import { exit } from 'std';
import { tests, assertEquals } from './tinytest.js';
import { serve, Response } from '../../lib/serve.js';
import { WebSocket } from '../../lib/websocket.js';

const server = serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch: (req, s) => (s.upgrade(req) ? undefined : new Response('x')),
  websocket: {
    maxPayloadLength: 64 * 1048576,
    message(ws, data) {
      ws.send(data);
    },
  },
});

/** bytes that show a fragment missing, twice or out of order */
function pattern(n) {
  const bytes = new Uint8Array(n);

  for(let i = 0; i < n; i++) bytes[i] = (i + (i >> 19) * 7) & 255;

  return bytes;
}

function echo(message) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/`),
      timer = setTimeout(() => reject(new Error('timeout')), 10000);

    ws.binaryType = 'arraybuffer';
    ws.addEventListener('open', () => ws.send(message));
    ws.addEventListener('message', e => {
      clearTimeout(timer);
      ws.close();
      resolve(e.data);
    });
  });
}

/** index of the first difference, -1 if equal */
function differs(a, b) {
  if(a.length != b.length) return Math.min(a.length, b.length);

  for(let i = 0; i < a.length; i++) if(a[i] !== b[i]) return i;

  return -1;
}

await tests({
  async 'a binary message of several fragments'() {
    const sent = pattern(5 * 1048576 + 3),
      received = new Uint8Array(await echo(sent.buffer));

    assertEquals(received.length, sent.length);
    assertEquals(differs(sent, received), -1);
  },
  async 'a text message of several fragments'() {
    const sent = 'abcdefgh€ä😀'.repeat(150000),
      received = await echo(sent);

    assertEquals(received.length, sent.length);
    assertEquals(received === sent, true);
  },
  async 'multibyte characters split between receive chunks'() {
    for(const char of ['ä', '€', '😀'])
      for(const lead of ['', 'x', 'xx', 'xxx']) {
        const sent = lead + char.repeat(5000);

        assertEquals((await echo(sent)) === sent, true);
      }
  },
  async 'a message of exactly one fragment'() {
    const sent = pattern(512 * 1024),
      received = new Uint8Array(await echo(sent.buffer));

    assertEquals(differs(sent, received), -1);
  },
});

server.stop(true);
exit(0);
