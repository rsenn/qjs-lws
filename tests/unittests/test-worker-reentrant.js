/**
 * A second JSRuntime (an os.Worker) loading lws.so after the main thread used
 * it gets working native closures (timers, pollfd and service functions) and
 * its own class prototypes, and leaves those of the main thread alone.
 */
import * as os from 'os';
import { exit, getenv } from 'std';
import { tests, eq } from './tinytest.js';
import { LWSContext, View, Buffer } from 'lws.so';

const lwsSo = getenv('QUICKJS_MODULE_PATH').split(/[;:]/).map(d => d + '/lws.so').find(f => os.stat(f)[1] === 0);
const fixtures = import.meta.url.replace(/^file:\/\//, '').replace(/[^/]*$/, 'fixtures/');

function timerType() {
  const ctx = new LWSContext({ protocols: [{ name: 'http', callback: () => 0 }] });
  const ret = typeof ctx.schedule(() => {}, 10).cancel;

  ctx.destroy();
  return ret;
}

function loadInWorker(name) {
  const w = new os.Worker(fixtures + name);

  return new Promise(resolve => {
    w.onmessage = e => {
      if(!e.data.done) return;

      w.onmessage = null;
      resolve(e.data);
    };
    w.postMessage({ lws: lwsSo });
    os.setTimeout(() => resolve({ error: 'worker timeout' }), 5000);
  });
}

const mainTimer = timerType();
const reply = await loadInWorker('lws-reentrant-worker.js');

await tests({
  'native closures work in the main thread and in a worker'() {
    eq(undefined, reply.error);
    eq('function', mainTimer);
    eq('function', reply.timer);
    eq('function', timerType());
  },

  'a worker leaves the prototypes of the main thread alone'() {
    eq(true, reply.view);
    eq(true, new View(new ArrayBuffer(4)) instanceof View);
    eq(true, new Buffer(new ArrayBuffer(4)) instanceof Buffer);
  },

});

exit(0);
