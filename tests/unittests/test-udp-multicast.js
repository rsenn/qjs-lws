/* the socket options of a UDPSocket, on a real socket */
import { setTimeout } from 'os';
import { exit } from 'std';
import { tests, assert, assertEquals } from './tinytest.js';
import { UDPSocket } from '../../lib/udpsocket.js';
import { toString } from 'lws.so';
import { freePort } from './subprocess-utils.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const group = '239.255.71.3';

function throws(fn) {
  try {
    fn();
  } catch(e) {
    return e.message;
  }
}

await tests({
  async 'a datagram to a joined group arrives'() {
    const port = freePort(),
      receiver = new UDPSocket(),
      got = [];

    receiver.addEventListener('message', ({ data }) => got.push(toString(data)));
    receiver.bind('0.0.0.0', port);
    receiver.addMembership(group, '127.0.0.1');

    const sender = new UDPSocket({ address: group, port });

    sender.setMulticastInterface('127.0.0.1').setMulticastTTL(1).setMulticastLoopback(true);
    await sleep(50);
    sender.send('hello');
    await sleep(200);
    assertEquals(got.join(), 'hello');

    receiver.dropMembership(group, '127.0.0.1');
    sender.send('again');
    await sleep(200);
    assertEquals(got.join(), 'hello');

    sender.close();
    receiver.close();
  },

  async 'options the system refuses throw'() {
    const socket = new UDPSocket();

    socket.bind('127.0.0.1', freePort());
    socket.setBroadcast(true).setTTL(32);

    assert(/Invalid argument/.test(throws(() => socket.setTTL(1000))), 'ttl 1000');
    assert(/Invalid argument/.test(throws(() => socket.addMembership('not an address'))), 'bad group');
    assert(throws(() => socket.dropMembership(group)), 'group never joined');
    socket.close();
  },
});

exit(0);
