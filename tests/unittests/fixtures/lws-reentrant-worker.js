/* os.Worker body for test-worker-reentrant.js: reports what lws.so does in a
   second JSRuntime. A worker has no module-path normalizer of its own, so the
   parent passes the full path of lws.so. */
import * as os from 'os';

os.Worker.parent.onmessage = async e => {
  try {
    const { LWSContext, View } = await import(e.data.lws);
    const ctx = new LWSContext({ protocols: [{ name: 'http', callback: () => 0 }] });
    const timer = typeof ctx.schedule(() => {}, 10).cancel;

    ctx.destroy();
    os.Worker.parent.postMessage({ done: true, timer, view: new View(new ArrayBuffer(4)) instanceof View });
  } catch(err) {
    os.Worker.parent.postMessage({ done: true, error: String(err) });
  }
};
