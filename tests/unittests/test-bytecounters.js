/* bytesRead / bytesWritten / writableLength on Bun.connect()/Bun.listen() sockets and TCPSocket.
   Run: qjsm tests/unittests/test-bytecounters.js */
import { listen } from '../../lib/listen.js';
import { connect } from '../../lib/connect.js';
import { TCPSocket } from '../../lib/tcpsocket.js';
import { setTimeout } from 'os';
import { exit } from 'std';
import { freePort } from './subprocess-utils.js';

let failed = 0;
const check = (name, ok, extra = '') => {
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : ' ' + extra));
  if(!ok) failed++;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms) => {
  for(let t = 0; t < ms; t += 20) {
    if(fn()) return true;
    await sleep(20);
  }
  return false;
};

async function main() {
  const port = freePort();
  let server;
  const l = listen({
    hostname: '127.0.0.1',
    port,
    socket: { open: s => (server = s), data: (s, b) => s.write(b) },
  });
  let got = 0;
  const c = await connect({ hostname: '127.0.0.1', port, socket: { data: (s, b) => (got += b.length) } });

  check('connect: counters start at 0', c.bytesRead === 0 && c.bytesWritten === 0 && c.writableLength === 0);
  check('write returns utf-8 byte count', c.write('héllo\n') === 7);
  c.write(new Uint8Array(10));
  check('bytesWritten adds up', c.bytesWritten === 17, c.bytesWritten);
  await until(() => got >= 17, 2000);
  check('bytesRead counts echoed bytes', c.bytesRead === 17, c.bytesRead);
  check('accepted socket counts both ways', server?.bytesRead === 17 && server?.bytesWritten === 17, `${server?.bytesRead}/${server?.bytesWritten}`);
  check('writableLength is a number after flush', c.writableLength === 0);
  c.end();
  await until(() => c.readyState === 3, 2000);
  check('writableLength is 0 once closed', c.writableLength === 0);
  l.stop();
  await sleep(100);

  /* TCPSocket */
  const port2 = port + 1;
  const l2 = listen({ hostname: '127.0.0.1', port: port2, socket: { data: (s, b) => s.write(b) } });
  let rx = 0;
  const t = await TCPSocket.connect({ hostname: '127.0.0.1', port: port2, socket: { data: (s, b) => (rx += b.byteLength ?? b.length) } });

  check('TCPSocket: counters start at 0', t.bytesRead === 0 && t.bytesWritten === 0);
  check('TCPSocket: send returns byte count', t.send('abcdef') === 6);
  await until(() => rx >= 6, 2000);
  check('TCPSocket: bytesWritten', t.bytesWritten === 6, t.bytesWritten);
  check('TCPSocket: bytesRead', t.bytesRead === 6, t.bytesRead);
  check('TCPSocket: writableLength is 0', t.writableLength === 0);
  t.close();
  await sleep(100);
  l2.stop();
  await sleep(100);

  console.log(failed ? failed + ' FAILED' : 'all passed');
  exit(failed ? 1 : 0);
}

main().catch(e => {
  console.log('exception', e, e?.stack);
  exit(1);
});
