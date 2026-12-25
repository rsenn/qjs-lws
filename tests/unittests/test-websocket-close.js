/* WHATWG close() semantics of WebSocket, client and server side: readyState and the close
   event's code and reason. Run: qjsm tests/unittests/test-websocket-close.js */
import { tests, assert, eq } from './tinytest.js';
import { serve, Response } from '../../lib/serve.js';
import { WebSocket, CLOSING } from '../../lib/websocket.js';
import * as os from 'os';
import * as std from 'std';

const sleep = ms => new Promise(r => os.setTimeout(r, ms));
const until = async (fn, ms = 3000) => {
  for(let t = 0; t < ms && !fn(); t += 20) await sleep(20);
  return !!fn();
};

let serverClose, serverState;

const server = serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: (req, s) => (s.upgrade(req) ? undefined : new Response('no')),
  websocket: {
    message(ws, data) {
      if(data == 'bye') ws.close(4001, 'server says bye');
      else ws.close();
      serverState = ws.readyState;
    },
    close: (ws, code, reason) => (serverClose = [code, reason]),
  },
});

async function open() {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);

  ws.onclose = e => (ws.closed = [e.code, e.reason]);
  await new Promise(r => (ws.onopen = r));
  serverClose = serverState = undefined;
  return ws;
}

const same = (a, b) => eq(JSON.stringify(a), JSON.stringify(b));

await tests({
  async 'close() sets CLOSING at once, the event has code 1000'() {
    const ws = await open();

    ws.close();
    eq(ws.readyState, CLOSING);
    assert(await until(() => ws.closed && serverClose), 'no close event');
    same(ws.closed, [1000, '']);
    same(serverClose, [1000, '']);
    eq(ws.readyState, 3);
  },

  async 'close(code, reason) is what both sides report, a second close() changes nothing'() {
    const ws = await open();

    ws.close(4000, 'done');
    ws.close(4999, 'again');
    assert(await until(() => ws.closed && serverClose), 'no close event');
    same(ws.closed, [4000, 'done']);
    same(serverClose, [4000, 'done']);
  },

  async 'close() while connecting: no open, error and then close with 1006'() {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`),
      events = [];

    ws.onopen = () => events.push('open');
    ws.onerror = () => events.push('error');
    ws.onclose = e => events.push(`close ${e.code}`);
    ws.close();
    eq(ws.readyState, CLOSING);
    assert(await until(() => events.length > 1), events.join());
    await sleep(100);
    eq(events.join(), 'error,close 1006');
    eq(ws.readyState, 3);
  },

  async 'a close() by the server: CLOSING there, its code and reason on both sides'() {
    const ws = await open();

    ws.send('bye');
    assert(await until(() => ws.closed && serverClose), 'no close event');
    eq(serverState, CLOSING);
    same(ws.closed, [4001, 'server says bye']);
    same(serverClose, [4001, 'server says bye']);
  },
});

std.exit(0);
