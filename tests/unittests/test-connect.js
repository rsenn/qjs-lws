/* Bun.connect() (lib/connect.js): TCP and UNIX against in-process lws raw
   echo servers. Run: qjsm tests/unittests/test-connect.js */
import { listen } from '../../lib/listen.js';
import { connect } from '../../lib/connect.js';
import { TCPSocket } from '../../lib/tcpsocket.js';
import { setTimeout, remove } from 'os';
import { LWS_SERVER_OPTION_UNIX_SOCK, LWS_SERVER_OPTION_ONLY_RAW } from 'lws.so';
import createContext from '../../lib/lws/context.js';
import { raw } from '../../lib/lws/protocols.js';
import { exit } from 'std';
import { freePort } from './subprocess-utils.js';

/* bare qjs has no TextEncoder/TextDecoder */
const dec = { decode: b => decodeURIComponent(escape(String.fromCharCode(...new Uint8Array(b)))) };
let failed = 0;
const check = (name, ok, extra = '') => {
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : ' ' + extra));
  if(!ok) failed++;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout: ' + what)), ms))]);

/* raw echo server on a TCP port or a UNIX path (`target`: { port } | { unix });
   `received` collects what arrived, `conns` the open server-side wsis */
function server(target, { echo = true } = {}) {
  const received = [];
  const conns = [];
  const ctx = createContext({
    ...(target.unix ? { port: 0, iface: target.unix, options: LWS_SERVER_OPTION_UNIX_SOCK | LWS_SERVER_OPTION_ONLY_RAW } : { port: target.port, iface: '127.0.0.1', options: LWS_SERVER_OPTION_ONLY_RAW }),
    listenAcceptRole: 'raw-skt',
    listenAcceptProtocol: 'raw',
    protocols: [
      {
        name: 'raw',
        ...raw({
          open: wsi => void conns.push(wsi),
          message: (wsi, data) => {
            received.push(dec.decode(data));
            if(echo) wsi.write(data);
          },
          close: wsi => void conns.splice(conns.indexOf(wsi), 1),
        }),
      },
    ],
  });

  return { received, conns, stop: () => ctx.destroy() };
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
  sock.end(new Uint8Array([0x62, 0x79, 0x65, 0x0a]));
  await withTimeout(closed, 3000, label + ' close');
  check(label + ': write/end/close order', events[0] === 'open' && events.at(-1) === 'close' && events.filter(e => e === 'close').length === 1, events.join(','));
  check(label + ': readyState closed', sock.readyState === 3);
  await sleep(100);
  check(label + ': data written before end() and end(data) reach the server', srv.received.join('').endsWith('last\nbye\n'), JSON.stringify(srv.received));
}

async function main() {
  /* TCP */
  const port = freePort();

  let srv = server({ port });
  await roundTrip('tcp', { hostname: '127.0.0.1', port }, srv);
  srv.stop();

  /* hostname resolution (async DNS: no fd yet when clientConnect returns) */
  srv = server({ port });
  {
    let err;
    const s = await withTimeout(connect({ hostname: 'localhost', port, socket: {} }), 3000, 'localhost').catch(e => (err = e));

    check('tcp: hostname localhost connects', !err && s?.readyState === 1, String(err?.message));
    s?.end?.();
    await sleep(100);
  }
  srv.stop();

  /* UNIX */
  srv = server({ unix: sockPath });
  await roundTrip('unix', { unix: sockPath }, srv);
  srv.stop();
  try {
    remove(sockPath);
  } catch(e) {}

  /* TCPSocket over a UNIX path: lws opens it inside the constructor (formerly tcpsocket-unix-connect-throws) */
  srv = server({ unix: sockPath });
  {
    const ev = [];
    const s = new TCPSocket({ address: '+' + sockPath, port: 0 });

    s.onopen = () => (ev.push('open'), s.write('ping\n'));
    s.onmessage = e => (ev.push('msg:' + dec.decode(e.data)), s.close());
    s.onclose = () => ev.push('close');
    await sleep(300);
    check('TCPSocket unix: open, echo, close', ev.join() === 'open,msg:ping\n,close', JSON.stringify(ev));
  }
  srv.stop();
  try {
    remove(sockPath);
  } catch(e) {}

  /* a connect that lws fails at once throws instead of staying silent (formerly unix-connect-failure-silent) */
  {
    let thrown;

    try {
      new TCPSocket({ address: '+/run/user/1000/qjslws-does-not-exist.sock', port: 0 });
    } catch(e) {
      thrown = e;
    }
    check('TCPSocket: missing unix path throws', thrown instanceof Error && /failed/.test(thrown.message), String(thrown?.message));
  }

  /* chunk boundaries kept + newline-delimited JSON exchange (control-socket shape) */
  srv = server({ unix: sockPath }, { echo: false });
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
    const reply = s => c.write(s);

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
  try {
    remove(sockPath);
  } catch(e) {}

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

  /* the end handler runs when the server ends the connection, not when the client does */
  for(const [who, expected] of [['server', 'open,end,close'], ['client', 'open,close']]) {
    const port = freePort();
    const listener = listen({ hostname: '127.0.0.1', port, socket: { data() {}, open: s => who == 'server' && s.end() } });
    const events = [];
    const s = await connect({ hostname: '127.0.0.1', port, socket: { data() {}, open: () => events.push('open'), end: () => events.push('end'), close: () => events.push('close') } });

    if(who == 'client') s.end();
    await sleep(300);
    check('end handler, closed by the ' + who, events.join() === expected, events.join());
    listener.stop();
  }

  for(const [hostname, code] of [['127.0.0.1', 'ECONNREFUSED'], ['no-such-host.invalid', 'ENOTFOUND']]) {
    let error;
    await connect({ hostname, port: 1, socket: {} }).catch(e => (error = e));
    check('failed connect has the code ' + code, error?.code === code, String(error?.code));
  }

  console.log(failed ? failed + ' FAILED' : 'all passed');
  exit(failed ? 1 : 0);
}

main().catch(e => {
  console.log('FAIL exception', e?.stack ?? e);
  exit(1);
});
