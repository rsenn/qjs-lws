/* an LWSVhost that fails to listen, or outlives its context */
import { tests, assert, assertEquals } from './tinytest.js';
import { LWSContext, LWSVhost, createServer } from 'lws.so';
import { freePort } from './subprocess-utils.js';

const protocols = [{ name: 'http', callback: () => 0 }];

function orphan() {
  const ctx = new LWSContext({ protocols });
  const vh = new LWSVhost(ctx, { vhostName: 'v', protocols });
  ctx.destroy();
  return vh;
}

await tests({
  'a busy port throws EADDRINUSE'() {
    const port = freePort();
    const server = createServer({ port, vhostName: 'a', protocols });
    let error;
    try {
      new LWSVhost(server, { vhostName: 'b', iface: '127.0.0.1', port, protocols });
    } catch(e) {
      error = e;
    }
    server.destroy();
    assertEquals(error?.code, 'EADDRINUSE', String(error));
  },

  'a getter after ctx.destroy() throws'() {
    const vh = orphan();
    let error;
    try {
      vh.name;
    } catch(e) {
      error = e;
    }
    assert(error && /destroyed/.test(error.message), String(error));
  },

  'destroy() after ctx.destroy() is harmless'() {
    const vh = orphan();
    assertEquals(vh.destroy(), true);
    assertEquals(vh.destroy(), true);
  },

  'destroy() before ctx.destroy()'() {
    const ctx = new LWSContext({ protocols });
    const vh = new LWSVhost(ctx, { vhostName: 'v', protocols });
    vh.destroy();
    assertEquals(ctx.destroy(), true);
  },
});
