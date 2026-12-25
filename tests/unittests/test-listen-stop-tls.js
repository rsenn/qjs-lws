/* Bun.listen() (lib/listen.js): stop() keeping or closing connections, and tls. openssl is the
   TLS client, connect() has none. Run: qjsm tests/unittests/test-listen-stop-tls.js */
import { tests, assert, eq } from './tinytest.js';
import { listen } from '../../lib/listen.js';
import { connect } from '../../lib/connect.js';
import * as os from 'os';
import * as std from 'std';

const sleep = ms => new Promise(r => os.setTimeout(r, ms));
const until = async (fn, ms = 3000) => {
  for(let t = 0; t < ms && !fn(); t += 20) await sleep(20);
  return !!fn();
};
const text = b => String.fromCharCode(...new Uint8Array(b));
const refused = async target => {
  try {
    (await connect({ ...target, socket: {} })).end();
    return false;
  } catch(e) {
    return true;
  }
};

async function client(target) {
  const c = { got: '', closed: false };

  c.socket = await connect({ ...target, socket: { data: (s, b) => (c.got += text(b)), close: () => (c.closed = true) } });
  return c;
}

/* echo through openssl s_client, without blocking the event loop the server runs in */
async function tlsEcho(port, payload, expect = payload.length) {
  const where = typeof port == 'string' ? ['-unix', port] : ['-connect', `127.0.0.1:${port}`];
  const [inr, inw] = os.pipe();
  const [outr, outw] = os.pipe();
  const pid = os.exec(['openssl', 's_client', '-quiet', ...where], { block: false, stdin: inr, stdout: outw, stderr: os.open('/dev/null', os.O_WRONLY) });
  const buf = new ArrayBuffer(65536);
  let got = '';

  os.close(inr);
  os.close(outw);
  os.setReadHandler(outr, () => {
    const n = os.read(outr, buf, 0, buf.byteLength);

    if(n > 0) got += text(buf.slice(0, n));
    else os.setReadHandler(outr, null);
  });

  const out = Uint8Array.from(payload, ch => ch.charCodeAt(0)).buffer;

  if(out.byteLength) os.write(inw, out, 0, out.byteLength);
  await until(() => got.length >= expect, 5000);
  os.kill(pid, os.SIGTERM);
  os.waitpid(pid, 0);
  os.setReadHandler(outr, null);
  os.close(inw);
  os.close(outr);
  return got;
}

const echo = { data: (s, b) => s.write(b) };
const sockPath = `/tmp/qjs-lws-listen-stop-${os.getpid()}.sock`;

async function stopKeeps(options, target) {
  const sockets = [];
  const listener = listen({ ...options, socket: { ...echo, open: s => sockets.push(s) } });
  const t = target ?? { hostname: '127.0.0.1', port: listener.port };
  const c = await client(t);

  await until(() => sockets.length);
  listener.stop();
  await sleep(100);
  c.socket.write('still');
  assert(await until(() => c.got == 'still'), 'connection died with stop()');
  assert(await refused(t), 'still listening after stop()');
  c.socket.end();
  assert(await until(() => sockets[0].readyState == 3), 'server side not closed');
}

await tests({
  async 'stop() closes the listener and keeps open connections'() {
    await stopKeeps({ hostname: '127.0.0.1', port: 0 });
  },

  async 'stop() does the same for a UNIX listener and removes the file'() {
    await stopKeeps({ unix: sockPath }, { unix: sockPath });
    eq(os.stat(sockPath)[1] != 0, true);
  },

  async 'the port is free again after stop(), with the old connection open'() {
    const a = listen({ hostname: '127.0.0.1', port: 0, socket: echo });
    const c = await client({ hostname: '127.0.0.1', port: a.port });

    a.stop();
    await sleep(100);

    const b = listen({ hostname: '127.0.0.1', port: a.port, socket: echo });
    const d = await client({ hostname: '127.0.0.1', port: a.port });

    c.socket.write('old');
    d.socket.write('new');
    assert(await until(() => c.got == 'old' && d.got == 'new'), `${c.got} ${d.got}`);
    c.socket.end();
    d.socket.end();
    b.stop(true);
  },

  async 'stop(true) closes open connections, also after stop()'() {
    for(const first of [false, true]) {
      const sockets = [];
      const listener = listen({ hostname: '127.0.0.1', port: 0, socket: { open: s => sockets.push(s) } });
      const c = await client({ hostname: '127.0.0.1', port: listener.port });

      await until(() => sockets.length);
      if(first) listener.stop();
      await sleep(50);
      listener.stop(true);
      assert(await until(() => c.closed), `client not closed, stop() first: ${first}`);
    }
  },

  async 'tls: data is echoed, also more than one TLS record'() {
    const listener = listen({ hostname: '127.0.0.1', port: 0, tls: true, socket: echo });

    eq(await tlsEcho(listener.port, 'secret\n'), 'secret\n');

    const big = 'x'.repeat(40000) + '\n';

    eq((await tlsEcho(listener.port, big)).length, big.length);
    listener.stop(true);
  },

  async 'tls: also on a UNIX socket'() {
    const listener = listen({ unix: sockPath, tls: true, socket: echo });

    eq(await tlsEcho(sockPath, 'secret\n'), 'secret\n');
    listener.stop(true);
  },

  async 'tls: open fires after the handshake, for a server that speaks first'() {
    let opens = 0;
    const listener = listen({ hostname: '127.0.0.1', port: 0, tls: true, socket: { open: s => (opens++, s.write('greeting\n')), data() {} } });

    eq(await tlsEcho(listener.port, '', 9), 'greeting\n');
    eq(opens, 1);
    listener.stop(true);
  },

  async 'tls: a plaintext client never reaches the socket handlers'() {
    for(const tls of [true, { rejectUnauthorized: false }]) {
      let data = '',
        opened = 0;
      const listener = listen({ hostname: '127.0.0.1', port: 0, tls, socket: { open: () => opened++, data: (s, b) => (data += text(b)) } });
      const c = await client({ hostname: '127.0.0.1', port: listener.port });

      c.socket.write('GET / HTTP/1.1\r\nhost: x\r\n\r\n');
      await sleep(400);
      eq(data, '');
      eq(opened, 0);
      eq(c.got.startsWith('HTTP/'), false);
      c.socket.end();
      listener.stop(true);
    }
  },
});

std.exit(0);
