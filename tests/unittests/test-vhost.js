/* an LWSVhost that fails to listen, or outlives its context */
import { tests, assert, assertEquals } from './tinytest.js';
import { LWSContext, LWSVhost, LWSMPRO_CALLBACK, createServer } from 'lws.so';
import * as os from 'os';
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

  'rejected arguments throw'() {
    const ctx = new LWSContext({ protocols });
    const mounts = [{ mountpoint: '/x', protocol: 'nope', originProtocol: LWSMPRO_CALLBACK }];

    for(const [options, type] of [
      [{ vhostName: 'p', port: 70000, protocols }, RangeError],
      [{ vhostName: 'm', protocols, mounts }, TypeError],
    ]) {
      let error;
      try {
        new LWSVhost(ctx, options);
      } catch(e) {
        error = e;
      }
      assert(error instanceof type, String(error));
    }

    ctx.destroy();
  },

  async 'ctx.destroy() inside a callback of the vhost'() {
    const port = freePort();
    const ctx = new LWSContext({ protocols });
    const client = new LWSContext({ protocols: [{ name: 'c', onClientConnectionError() {} }] });
    let vh, result;

    const done = new Promise(resolve => {
      vh = new LWSVhost(ctx, {
        vhostName: 'v',
        iface: '127.0.0.1',
        port,
        protocols: [
          {
            name: 'http',
            onHttp() {
              ctx.destroy();
              try {
                vh.name;
              } catch(e) {
                result = [e.message, vh.destroy()];
              }
              resolve();
              return -1;
            },
          },
        ],
      });
    });

    client.clientConnect(`http://127.0.0.1:${port}/`, { localProtocolName: 'c', method: 'GET' });
    await done;
    await new Promise(resolve => os.setTimeout(resolve, 50));
    client.destroy();

    assertEquals(String(result), 'LWSVhost has been destroyed,true');
  },
});
