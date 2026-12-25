/* the TLS listeners of TCPSocket (lib/tcpsocket.js): nothing is announced before the handshake.
   openssl is the TLS client. Run: qjsm tests/unittests/test-tcpsocket-listen-tls.js */
import { tests, assert, eq } from './tinytest.js';
import { TCPSocket } from '../../lib/tcpsocket.js';
import createServer from '../../lib/lws/context.js';
import { connect } from '../../lib/connect.js';
import { listen } from '../../lib/listen.js';
import { generateSelfSignedCert } from '../../lib/lws/tls.js';
import { LWS_SERVER_OPTION_ONLY_RAW, LWS_SERVER_OPTION_FALLBACK_TO_APPLY_LISTEN_ACCEPT_CONFIG } from 'lws.so';
import { freePort } from './subprocess-utils.js';
import * as os from 'os';
import * as std from 'std';

const sleep = ms => new Promise(r => os.setTimeout(r, ms));
const until = async (fn, ms = 5000) => {
  for(let t = 0; t < ms && !fn(); t += 20) await sleep(20);
  return !!fn();
};
const text = b => String.fromCharCode(...new Uint8Array(b));

/* what openssl s_client gets back after sending payload, without blocking the event loop */
async function tlsEcho(port, payload) {
  const [inr, inw] = os.pipe();
  const [outr, outw] = os.pipe();
  const pid = os.exec(['openssl', 's_client', '-quiet', '-connect', `127.0.0.1:${port}`], { block: false, stdin: inr, stdout: outw, stderr: os.open('/dev/null', os.O_WRONLY) });
  const buf = new ArrayBuffer(4096);
  let got = '';

  os.close(inr);
  os.close(outw);
  os.setReadHandler(outr, () => {
    const n = os.read(outr, buf, 0, buf.byteLength);

    if(n > 0) got += text(buf.slice(0, n));
    else os.setReadHandler(outr, null);
  });

  const out = Uint8Array.from(payload, ch => ch.charCodeAt(0)).buffer;

  os.write(inw, out, 0, out.byteLength);
  await until(() => got.length >= payload.length);
  os.kill(pid, os.SIGTERM);
  os.waitpid(pid, 0);
  os.setReadHandler(outr, null);
  os.close(inw);
  os.close(outr);
  return got;
}

async function plaintext(port) {
  const c = await connect({ hostname: '127.0.0.1', port, socket: { data() {} } });

  c.write('GET / HTTP/1.1\r\n\r\n');
  await sleep(400);
  c.end();
  await sleep(200);
}

/* connect({ tls }) against listen({ tls }): what comes back, or how it fails */
async function tlsConnect(port, tls) {
  const events = [];
  let got = '';

  try {
    const socket = await connect({ hostname: '127.0.0.1', port, tls, socket: { open: () => events.push('open'), data: (s, d) => (got += String.fromCharCode(...d)), error() {} } });

    socket.write('secret\n');
    await until(() => got.length >= 7);
    socket.end();
  } catch(e) {
    return { events: events.join(), failed: true };
  }

  return { events: events.join(), got };
}

await tests({
  async 'protocol(): a tls server calls back after the handshake, never for plaintext'() {
    const port = freePort();
    let calls = 0;
    const server = createServer({
      port,
      tls: true,
      vhostName: 'localhost',
      options: LWS_SERVER_OPTION_ONLY_RAW | LWS_SERVER_OPTION_FALLBACK_TO_APPLY_LISTEN_ACCEPT_CONFIG,
      listenAcceptRole: 'raw-skt',
      listenAcceptProtocol: 'raw',
      protocols: [
        TCPSocket.protocol('raw', socket => {
          calls++;
          socket.onmessage = e => socket.write(e.data);
        }),
      ],
    });

    await plaintext(port);
    eq(calls, 0);
    eq(await tlsEcho(port, 'secret\n'), 'secret\n');
    eq(calls, 1);
    server.destroy();
  },

  async 'connect({ tls }): verifies unless told not to, opens after the handshake'() {
    const port = freePort();
    const server = listen({ hostname: '127.0.0.1', port, tls: true, socket: { data: (s, d) => s.write(d) } });

    eq((await tlsConnect(port, { rejectUnauthorized: false })).got, 'secret\n');
    for(const tls of [true, {}]) eq(JSON.stringify(await tlsConnect(port, tls)), '{"events":"","failed":true}');
    server.stop(true);
  },

  async 'connect({ tls }): a ca it is given is trusted, for the name it was made for'() {
    const { cert, key } = generateSelfSignedCert({ commonName: 'localhost' });
    const port = freePort();
    const server = listen({ hostname: '127.0.0.1', port, tls: { cert, key }, socket: { data: (s, d) => s.write(d) } });

    eq((await tlsConnect(port, { ca: cert, serverName: 'localhost' })).got, 'secret\n');
    eq((await tlsConnect(port, { ca: cert, serverName: 'other.example' })).failed, true);
    server.stop(true);
  },

  async 'connect({ tls }) to a plaintext server fails'() {
    const port = freePort();
    const server = listen({ hostname: '127.0.0.1', port, socket: { open: s => s.write('plain\n'), data() {} } });

    eq(JSON.stringify(await tlsConnect(port, { rejectUnauthorized: false })), '{"events":"","failed":true}');
    server.stop(true);
  },

  async 'static listen(): open after the handshake, nothing for plaintext'() {
    for(const tls of [true, { rejectUnauthorized: false }]) {
      const events = [];
      const port = freePort();
      const server = TCPSocket.listen({
        hostname: '127.0.0.1',
        port,
        tls,
        socket: { open: () => events.push('open'), data: (s, d) => s.write(d), close: () => events.push('close') },
      });

      await plaintext(port);
      eq(events.join(), '');
      eq(await tlsEcho(port, 'secret\n'), 'secret\n');
      assert(await until(() => events.join() == 'open,close'), events.join());
      server.stop();
    }
  },

  async 'listen(): accept after the handshake, nothing for plaintext'() {
    const port = freePort(),
      server = new TCPSocket({ tls: true });
    let accepts = 0;

    server.bind('127.0.0.1', port);
    server.addEventListener('accept', ({ socket }) => {
      accepts++;
      socket.onmessage = e => socket.write(e.data);
    });
    server.listen();

    await plaintext(port);
    eq(accepts, 0);
    eq(await tlsEcho(port, 'secret\n'), 'secret\n');
    eq(accepts, 1);
  },
});

std.exit(0);
