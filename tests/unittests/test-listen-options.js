/* Bun.listen(): port 0, listener.reload() and socket.timeout() */
import { setTimeout } from 'os';
import { exit } from 'std';
import { tests, assert, assertEquals } from './tinytest.js';
import { listen } from '../../lib/listen.js';
import { connect } from '../../lib/connect.js';
import { toString } from 'lws.so';
import { freePort } from './subprocess-utils.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const hostname = '127.0.0.1';

async function until(condition) {
  for(let i = 0; i < 200 && !condition(); i++) await sleep(10);

  assert(condition(), 'timed out');
}

await tests({
  async 'port 0 is the bound port'() {
    let opened = false;
    const listener = listen({ hostname, port: 0, socket: { open: () => (opened = true) } });

    assert(listener.port > 0, `port ${listener.port}`);

    const client = await connect({ hostname, port: listener.port, socket: {} });

    await until(() => opened);
    client.end();
    listener.stop();
  },

  async 'localhost has a port too'() {
    const a = listen({ hostname: 'localhost', port: 0, socket: {} }),
      port = freePort(),
      b = listen({ hostname: 'localhost', port, socket: {} });

    assert(a.port > 0, `port ${a.port}`);
    assertEquals(b.port, port);
    a.stop();
    b.stop();
  },

  async 'a busy port throws'() {
    const a = listen({ hostname, port: 0, socket: {} });
    let code;

    try {
      listen({ hostname, port: a.port, socket: {} });
    } catch(e) {
      code = e.code;
    }

    assertEquals(code, 'EADDRINUSE');
    a.stop();
  },

  async 'reload() replaces the handlers of open connections too'() {
    const seen = [];
    const listener = listen({ hostname, port: 0, socket: { data: (s, d) => seen.push('old ' + toString(d.buffer)) } });
    const client = await connect({ hostname, port: listener.port, socket: {} });

    client.write('1');
    await until(() => seen.length == 1);
    listener.reload({ socket: { data: (s, d) => seen.push('new ' + toString(d.buffer)) } });
    client.write('2');
    await until(() => seen.length == 2);

    assertEquals(seen.join(), 'old 1,new 2');
    client.end();
    listener.stop();
  },

  async 'timeout() runs the handler once, after the last byte'() {
    let fired = 0,
      server;
    const listener = listen({
      hostname,
      port: 0,
      socket: {
        open: s => ((server = s), s.timeout(0.3)),
        timeout: () => fired++,
      },
    });
    const client = await connect({ hostname, port: listener.port, socket: {} });

    for(let i = 0; i < 4; i++) {
      await sleep(150);
      client.write('x');
    }

    assertEquals(fired, 0);
    await sleep(700);
    assertEquals(fired, 1);
    assertEquals(server.readyState, 1);

    server.timeout(0.1);
    server.timeout(0);
    await sleep(250);
    assertEquals(fired, 1);
    client.end();
    listener.stop();
  },
});

exit(0);
