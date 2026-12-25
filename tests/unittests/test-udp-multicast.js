/* the socket options of a UDPSocket, on a real socket */
import { setTimeout } from 'os';
import { exit } from 'std';
import { tests, assert, assertEquals } from './tinytest.js';
import { UDPSocket } from '../../lib/udpsocket.js';
import { toString } from 'lws.so';
import { freePort } from './subprocess-utils.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const group = '239.255.71.3';
const ssmGroup = '232.71.3.1';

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

  async 'a source-specific membership receives only its source'() {
    /* the address the datagrams of a sender carry, learned with a plain membership */
    let source;

    for(const pass of ['learn', 'allowed', 'other']) {
      const port = freePort(),
        receiver = new UDPSocket(),
        got = [];

      receiver.addEventListener('message', ({ data, peer }) => (got.push(toString(data)), (source ??= peer.host)));
      receiver.bind('0.0.0.0', port);

      const from = pass == 'other' ? '192.0.2.1' : source;

      if(pass == 'learn') receiver.addMembership(ssmGroup, '127.0.0.1');
      else receiver.addSourceSpecificMembership(from, ssmGroup, '127.0.0.1');

      const sender = new UDPSocket({ address: ssmGroup, port });

      sender.setMulticastInterface('127.0.0.1').setMulticastTTL(1).setMulticastLoopback(true);
      await sleep(50);
      sender.send('hello');
      await sleep(200);
      assertEquals(got.join(), pass == 'other' ? '' : 'hello');

      if(pass != 'learn') {
        receiver.dropSourceSpecificMembership(from, ssmGroup, '127.0.0.1');
        sender.send('again');
        await sleep(200);
        assertEquals(got.join(), pass == 'other' ? '' : 'hello');
      }

      sender.close();
      receiver.close();
    }
  },

  async 'options the system refuses throw'() {
    const socket = new UDPSocket();

    socket.bind('127.0.0.1', freePort());
    socket.setBroadcast(true).setTTL(32);

    assert(/Invalid argument/.test(throws(() => socket.setTTL(1000))), 'ttl 1000');
    assert(/Invalid argument/.test(throws(() => socket.addMembership('not an address'))), 'bad group');
    assert(throws(() => socket.dropMembership(group)), 'group never joined');
    assert(/Invalid argument/.test(throws(() => socket.addSourceSpecificMembership('not an address', ssmGroup))), 'bad source');
    assert(throws(() => socket.dropSourceSpecificMembership('127.0.0.1', ssmGroup)), 'source never joined');
    /* the native method with arguments missing, which UDPSocket never does */
    const wsi = UDPSocket.lws(socket);

    for(const args of [['addSourceSpecificMembership'], ['addSourceSpecificMembership', '127.0.0.1'], ['addMembership']]) assert(/missing argument/.test(throws(() => wsi.setSocketOption(...args))), args.join());

    socket.close();
  },

  async 'a source-specific membership of an IPv6 group'() {
    const socket = new UDPSocket();

    socket.bind('::1', freePort());
    socket.addSourceSpecificMembership('::1', 'ff35::4321', 'lo').dropSourceSpecificMembership('::1', 'ff35::4321', 'lo');
    assert(/Invalid argument/.test(throws(() => socket.addSourceSpecificMembership('127.0.0.1', 'ff35::4321'))), 'mixed families');
    socket.close();
  },
});

exit(0);
