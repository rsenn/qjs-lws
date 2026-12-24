/* os.Worker body for test-worker-reentrant.js: installs its own logLevel()
   handler, logs, churns contexts and leaves one behind for the teardown. */
import * as os from 'os';

os.Worker.parent.onmessage = async e => {
  try {
    const { LWSContext, logLevel, LLL_USER, log } = await import(e.data.lws);
    const lines = [];
    const make = () => new LWSContext({ protocols: [{ name: 'http', callback: () => 0 }] });

    logLevel(LLL_USER, (level, msg) => lines.push(msg));

    const ctx = make();
    log('from the worker');
    log(ctx, 'from a context of the worker');

    const listed = LWSContext.contexts.length;

    const gone = make();
    gone.destroy();
    log(gone, 'from a destroyed context');

    /* lws raises its own callbacks on the first service turn of the context */
    await new Promise(resolve => os.setTimeout(resolve, 100));

    for(let i = 0; i < 50; i++) make().destroy();

    const internal = lines.includes('EVENT_WAIT_CANCELLED'); /* a placeholder wsi line */

    os.Worker.parent.postMessage({ done: true, lines: lines.filter(l => l.includes('from')), listed, internal });
  } catch(err) {
    os.Worker.parent.postMessage({ done: true, error: `${err}\n${err.stack}` });
  }

  os.Worker.parent.onmessage = null;
};
