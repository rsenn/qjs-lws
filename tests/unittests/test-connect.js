/* Bun.connect() (lib/connect.js): TCP and UNIX against an in-process
   `sockets` echo server. Run: qjsm tests/unittests/test-connect.js */
import { connect } from '../../lib/connect.js';
import { setReadHandler, setTimeout, remove } from 'os';
import { exit } from 'std';

/* bare qjs has no TextEncoder/TextDecoder */
const dec = { decode: b => decodeURIComponent(escape(String.fromCharCode(...new Uint8Array(b)))) };
const enc = s => Uint8Array.from(unescape(encodeURIComponent(s)), c => c.charCodeAt(0));
let failed = 0;
const check = (name, ok, extra = '') => {
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : ' ' + extra));
  if(!ok) failed++;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout: ' + what)), ms))]);

/* echo server; `onData(bytes, conn)` may replace the default echo, `received` collects all bytes */
function server(family, addr, { echo = true } = {}) {
  const lsock = new Socket(family, SOCK_STREAM);
  const received = [];
  const conns = [];

  lsock.bind(addr);
  lsock.listen(5);
  setReadHandler(lsock.fd, () => {
    const c = lsock.accept(new SockAddr());

    conns.push(c);
    setReadHandler(c.fd, () => {
      const buf = new ArrayBuffer(65536);
      let n;

      try {
        n = c.recv(buf);
      } catch(e) {
        n = -1; /* ECONNRESET: peer closed a UNIX socket with unread data */
      }

      if(n <= 0) {
        setReadHandler(c.fd, null);
        try { c.close(); } catch(e) {}
        return;
      }
      received.push(dec.decode(buf.slice(0, n)));
      try {
        if(echo) c.send(buf.slice(0, n));
      } catch(e) {} /* EPIPE once the client has closed */
    });
  });

  return {
    received,
    conns,
    stop() {
      setReadHandler(lsock.fd, null);
      lsock.close();
      for(const c of conns) {
        try {
          setReadHandler(c.fd, null);
          c.close();
        } catch(e) {}
      }
    },
  };
}

const sockPath = '/run/user/1000/qjslws-test-connect-' + Date.now() + '.sock';

async function roundTrip(label, target, srv) {
  const events = [];
  const chunks = [];
  let done;
  const closed = new Promise(r => (done = r));
  const sock = await connect({
    ...target,
    data: { id: label },
    socket: {
      open: s => events.push('open'),
      data: (s, b) => (events.push('data'), chunks.push(b)),
      close: s => (events.push('close'), done()),
      error: (s, e) => events.push('error:' + e.message),
    },
  });

  check(label + ': resolves after open', events[0] === 'open' && sock.readyState === 1);
  check(label + ': socket.data passthrough', sock.data?.id === label);
  check(label + ': remoteAddress', typeof sock.remoteAddress == 'string' && sock.remoteAddress.length > 0, String(sock.remoteAddress));

  const n = sock.write('hello é\n');
  check(label + ': write returns utf-8 byte count', n === 9, String(n));
  sock.write(new Uint8Array([0x77, 0x6f, 0x72, 0x6c, 0x64, 0x0a]));
  sock.flush();

  await withTimeout(
    (async () => {
      while(dec.decode(Uint8Array.from(chunks.flatMap(c => [...c]))).length < 'hello é\nworld\n'.length - 0) await sleep(20);
    })(),
    3000,
    label + ' echo',
  );
  const all = dec.decode(Uint8Array.from(chunks.flatMap(c => [...c])));
  check(label + ': echo received as Uint8Array', chunks.every(c => c instanceof Uint8Array));
  check(label + ': echo content', all === 'hello é\nworld\n', JSON.stringify(all));
  check(label + ': server saw both writes', srv.received.join('') === 'hello é\nworld\n', JSON.stringify(srv.received));

  sock.write('last\n');
  sock.end();
  await withTimeout(closed, 3000, label + ' close');
  check(label + ': write/end/close order', events[0] === 'open' && events.at(-1) === 'close' && events.filter(e => e === 'close').length === 1, events.join(','));
  check(label + ': readyState closed', sock.readyState === 3);
  await sleep(100);
  check(label + ': data written before end() reaches the server', srv.received.join('').endsWith('last\n'), JSON.stringify(srv.received));
}

/* the echo servers need the `sockets` module, which a bare qjs cannot initialize: skip there */
let Socket, SockAddr, AF_INET, AF_UNIX, SOCK_STREAM;

async function main() {
  try {
    ({ Socket, SockAddr, AF_INET, AF_UNIX, SOCK_STREAM } = await import('sockets'));
    new SockAddr(AF_INET, '127.0.0.1', 0);
  } catch(e) {
    console.log('skipped: sockets module unavailable (' + e.message + ')');
    exit(0);
  }

  /* TCP */
  const addr = new SockAddr(AF_INET, '127.0.0.1', 0);
  const probe = new Socket(AF_INET, SOCK_STREAM);

  probe.bind(addr);
  const port = probe.local.port;
  probe.close();

  let srv = server(AF_INET, new SockAddr(AF_INET, '127.0.0.1', port));
  await roundTrip('tcp', { hostname: '127.0.0.1', port }, srv);
  srv.stop();

  /* hostname resolution (async DNS: no fd yet when clientConnect returns) */
  srv = server(AF_INET, new SockAddr(AF_INET, '127.0.0.1', port));
  {
    let err;
    const s = await withTimeout(connect({ hostname: 'localhost', port, socket: {} }), 3000, 'localhost').catch(e => (err = e));

    check('tcp: hostname localhost connects', !err && s?.readyState === 1, String(err?.message));
    s?.end?.();
    await sleep(100);
  }
  srv.stop();

  /* UNIX */
  srv = server(AF_UNIX, new SockAddr(AF_UNIX, sockPath));
  await roundTrip('unix', { unix: sockPath }, srv);
  srv.stop();
  try { remove(sockPath); } catch(e) {}

  /* chunk boundaries kept + newline-delimited JSON exchange (control-socket shape) */
  srv = server(AF_UNIX, new SockAddr(AF_UNIX, sockPath), { echo: false });
  {
    const lines = [];
    let buf = '';
    const sock = await connect({
      unix: sockPath,
      socket: {
        data: (s, b) => {
          buf += dec.decode(b);
          let i;
          while((i = buf.indexOf('\n')) >= 0) {
            lines.push(JSON.parse(buf.slice(0, i)));
            buf = buf.slice(i + 1);
          }
        },
      },
    });
    await sleep(50);
    const c = srv.conns[0];
    const reply = s => c.send(enc(s).buffer);

    sock.write(JSON.stringify({ op: 'hello', id: 1 }) + '\n');
    await sleep(50);
    check('json: request reached server', srv.received.join('') === '{"op":"hello","id":1}\n', JSON.stringify(srv.received));
    reply('{"ok":true,"id":1}\n{"ev":"x"');
    await sleep(50);
    reply(',"n":2}\n');
    await sleep(100);
    check('json: reply split over chunks reassembled by the caller', lines.length === 2 && lines[0].ok === true && lines[1].n === 2, JSON.stringify(lines));
    sock.end();
    await sleep(50);
  }
  srv.stop();
  try { remove(sockPath); } catch(e) {}

  /* chunk preservation: two separate sends arrive as received (no joining across reads is promised, no splitting) */
  /* errors: refused TCP, missing UNIX path */
  for(const [label, target] of [
    ['refused tcp', { hostname: '127.0.0.1', port: 1 }],
    ['missing unix path', { unix: '/run/user/qjslws-does-not-exist.sock' }],
  ]) {
    const seen = [];
    let err;

    try {
      await withTimeout(connect({ ...target, socket: { open: () => seen.push('open'), error: (s, e) => seen.push('error'), close: () => seen.push('close') } }), 3000, label);
    } catch(e) {
      err = e;
    }
    check(label + ': promise rejects with Error', err instanceof Error && !/^timeout/.test(err.message), String(err?.message));
    check(label + ': error handler called, no open', seen.includes('error') && !seen.includes('open'), seen.join(','));
  }

  const ce = [];
  await connect({ hostname: '127.0.0.1', port: 1, socket: { connectError: () => ce.push('connectError'), error: () => ce.push('error') } }).catch(() => {});
  check('connectError preferred over error for a failed connect', ce.join() === 'connectError', ce.join());

  let thrown;
  await connect({}).catch(e => (thrown = e));
  check('missing target rejects with TypeError', thrown instanceof TypeError);

  console.log(failed ? failed + ' FAILED' : 'all passed');
  exit(failed ? 1 : 0);
}

main().catch(e => {
  console.log('FAIL exception', e?.stack ?? e);
  exit(1);
});
