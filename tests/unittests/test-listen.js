/* Bun.listen() (lib/listen.js): TCP and UNIX, against Bun.connect() (lib/connect.js) clients.
   Run: qjsm tests/unittests/test-listen.js */
import { listen } from '../../lib/listen.js';
import { connect } from '../../lib/connect.js';
import { setTimeout, stat } from 'os';
import { exit } from 'std';
import { freePort } from './subprocess-utils.js';

const dec = { decode: b => decodeURIComponent(escape(String.fromCharCode(...new Uint8Array(b)))) };
let failed = 0;
const check = (name, ok, extra = '') => {
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : ' ' + extra));
  if(!ok) failed++;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms, what) => {
  for(let t = 0; t < ms; t += 20) {
    if(fn()) return true;
    await sleep(20);
  }
  return false;
};

const sockPath = '/run/user/1000/qjslws-test-listen-' + Date.now() + '.sock';

async function round(label, target) {
  const ev = [];
  const sockets = [];
  const listener = listen({
    ...target,
    data: { tag: label },
    socket: {
      open: s => (ev.push('open'), sockets.push(s)),
      data: (s, b) => (ev.push('data'), (s.got = (s.got ?? '') + dec.decode(b)), s.write(b)),
      close: s => ev.push('close'),
    },
  });
  const echoed = [];
  let closed = false;
  const c = await connect({
    ...(target.unix ? { unix: target.unix } : { hostname: '127.0.0.1', port: target.port }),
    socket: { data: (s, b) => echoed.push(dec.decode(b)), close: () => (closed = true) },
  });

  await until(() => sockets.length, 2000);
  check(label + ': open fired with a Socket', sockets.length === 1 && ev[0] === 'open' && sockets[0].readyState === 1);
  check(label + ': socket.data = options.data', sockets[0]?.data?.tag === label);
  c.write('hello é\n');
  c.write('world\n');
  await until(() => echoed.join('').length >= 'hello é\nworld\n'.length, 2000);
  check(label + ': data received and echoed back', echoed.join('') === 'hello é\nworld\n', JSON.stringify(echoed));
  check(label + ': server saw both writes', sockets[0]?.got === 'hello é\nworld\n', JSON.stringify(sockets[0]?.got));
  c.write('bye\n');
  c.end();
  await until(() => ev.includes('close'), 2000);
  check(label + ': close fired once after client end', ev.filter(e => e === 'close').length === 1, ev.join());
  check(label + ': readyState closed', sockets[0]?.readyState === 3);
  check(label + ': last write before end() reached the server', sockets[0]?.got.endsWith('bye\n'), JSON.stringify(sockets[0]?.got));

  /* server side end(): client sees close */
  const c2 = await connect({
    ...(target.unix ? { unix: target.unix } : { hostname: '127.0.0.1', port: target.port }),
    socket: { close: () => (closed = true) },
  });
  closed = false;
  await until(() => sockets.length === 2, 2000);
  sockets[1].end();
  await until(() => closed, 2000);
  check(label + ': server end() closes the client', closed);

  return listener;
}

async function main() {
  const port = freePort();
  let l = await round('tcp', { hostname: '127.0.0.1', port });

  check('tcp: listener hostname/port', l.hostname === '127.0.0.1' && l.port === port);
  l.stop();
  await sleep(100);

  let err;
  await connect({ hostname: '127.0.0.1', port, socket: {} }).catch(e => (err = e));
  check('tcp: refused after stop()', err instanceof Error);

  l = await round('unix', { unix: sockPath });
  check('unix: listener.unix', l.unix === sockPath && l.port === undefined);
  l.stop();
  await sleep(100);
  check('unix: socket file removed by stop()', stat(sockPath)?.[1] !== 0);

  /* stale socket file from a previous run does not block listen() */
  const a = listen({ unix: sockPath, socket: {} });
  // no stop(): simulate a crash by leaving the file behind after destroying
  a.stop();
  await sleep(100);
  const fs = await import('std');
  fs.open(sockPath, 'w').close();
  const got = [];
  const b = listen({ unix: sockPath, socket: { open: s => got.push('open') } });
  await connect({ unix: sockPath, socket: {} }).catch(e => got.push('err:' + e.message));
  await sleep(100);
  check('unix: stale file replaced', got.join() === 'open', got.join());
  b.stop();
  await sleep(100);

  /* stop() from inside a handler */
  let l3;
  let fired = false;
  l3 = listen({ unix: sockPath, socket: { open: s => (l3.stop(), (fired = true)) } });
  await connect({ unix: sockPath, socket: {} }).catch(() => {});
  await sleep(200);
  check('stop() inside a handler is safe', fired);

  /* written and stopped in one tick: nothing left to a later turn of the loop */
  const big = 'y'.repeat(100000) + '\n';
  let l4;
  l4 = listen({ unix: sockPath, socket: { data: s => (s.write('x\n'), s.write(big), l4.stop()) } });
  let received = '';
  const c4 = await connect({ unix: sockPath, socket: { data: (s, b) => (received += dec.decode(b)) } });
  c4.write('go');
  await until(() => received.length >= 2 + big.length, 2000);
  check('write() then stop() in one tick delivers', received === 'x\n' + big, String(received.length));

  /* a drain handler that returns something, with a write queued behind it */
  let l5, conn;
  l5 = listen({ unix: sockPath, socket: { open: s => (conn = s), drain: () => true } });
  let count = 0;
  await connect({ unix: sockPath, socket: { data: (s, b) => (count += b.byteLength) } });
  await until(() => conn, 2000);
  conn.write('y'.repeat(4000000));
  conn.write('z'.repeat(17));
  await until(() => count >= 4000017, 5000);
  check('drain() returning true does not close the socket', count === 4000017 && conn.readyState === 1, count + ' ' + conn.readyState);
  l5.stop();
  await sleep(100);

  let thrown;
  try {
    listen({});
  } catch(e) {
    thrown = e;
  }
  check('missing target throws TypeError', thrown instanceof TypeError);

  console.log(failed ? failed + ' FAILED' : 'all passed');
  exit(failed ? 1 : 0);
}

main().catch(e => {
  console.log('FAIL exception', e?.stack ?? e);
  exit(1);
});
