/**
 * RX/TX traces follow logLevel(): none without LLL_USER, and those of a
 * socket accepted by a listening vhost reach the handler.
 */
import { logLevel, LLL_ERR, LLL_USER } from 'lws.so';
import { listen } from '../../lib/listen.js';
import { connect } from '../../lib/connect.js';
import * as os from 'os';
import { tests, assert } from './tinytest.js';

const path = `/tmp/test-vhost-log-${os.getpid?.() ?? Date.now()}.sock`;

/* one line from the listener to the client, returns the lines logged */
async function exchange(level) {
  const lines = [];

  logLevel(level, (l, message) => lines.push(message));
  os.remove(path);

  const server = listen({ unix: path, socket: { open: s => s.write('hello-from-server\n'), data() {} } });
  let received;
  const done = new Promise(resolve => (received = resolve));

  await connect({
    unix: path,
    socket: {
      data(s) {
        s.end();
        received();
      },
    },
  });
  await done;
  server.stop(true);
  os.remove(path);
  return lines;
}

await tests({
  async 'no RX/TX lines without LLL_USER'() {
    const traffic = (await exchange(LLL_ERR)).filter(l => /\b[RT]X \d+ bytes/.test(l));

    assert(traffic.length == 0, `unexpected: ${traffic.join(' / ')}`);
  },

  async "an accepted socket's lines reach the handler"() {
    const lines = await exchange(LLL_USER | LLL_ERR);

    assert(
      lines.some(l => /adopted.*TX 18 bytes/.test(l)),
      `no TX line of the accepted socket in: ${lines.join(' / ')}`,
    );
  },
});
