/*
 * LWSSocket.tcpInfo: kernel TCP_INFO counters of a socket
 * (doc/DESIGN.md "Socket metering"). Linux only; elsewhere the getter is
 * undefined and the checks below are skipped.
 */
import { tests, assert, assertStrictEquals } from './tinytest.js';
import { LWSContext } from 'lws.so';
import * as std from 'std';
import * as os from 'os';
import { TCPSocket } from '../../lib/tcpsocket.js';
import { freePort } from './subprocess-utils.js';

const sleep = ms => new Promise(r => os.setTimeout(r, ms));

await tests({
  async 'tcpInfo reports state, counters and rtt of a connected socket'() {
    const port = freePort();
    const payload = 'x'.repeat(5000);
    let got = 0;

    const server = TCPSocket.listen({
      hostname: '127.0.0.1',
      port,
      socket: { open() {}, data(socket, data) { got += data.byteLength; } },
    });

    const client = await TCPSocket.connect({ hostname: '127.0.0.1', port, socket: { data() {} } });

    client.write(payload);
    for(let i = 0; i < 50 && got < payload.length; i++) await sleep(20);
    assertStrictEquals(payload.length, got);

    const infos = LWSContext.sockets().map(s => s.tcpInfo).filter(Boolean);

    assert(infos.length >= 2, `expected a client and a server socket, got ${infos.length}`);

    assert(infos.some(i => i.state == 'LISTEN'), 'listener not LISTEN');
    assertStrictEquals(2, infos.filter(i => i.state == 'ESTAB').length);

    for(const i of infos) {
      assert(typeof i.rtt == 'number' && i.rtt >= 0, 'rtt');
      assert(typeof i.bufferedAmount == 'number', 'bufferedAmount');
    }

    assert(infos.some(i => i.bytesSent >= payload.length), 'no socket counts the bytes it sent');
    assert(infos.some(i => i.bytesReceived >= payload.length), 'no socket counts the bytes it received');

    client.end?.();
    server.stop();
  },

  'a context without sockets lists no tcpInfo'() {
    const ctx = new LWSContext({ port: -1 });

    assertStrictEquals(0, ctx.sockets().filter(s => s.tcpInfo).length);
    ctx.destroy();
  },
});

std.exit(0);
