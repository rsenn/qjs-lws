/* exit.mjs: a script that only fetches ends by itself; no exit() here */
import { args, fetch } from './harness.mjs';

await (await fetch(args[0] + '/echo')).text();
const t0 = Date.now();
globalThis.addEventListener?.('beforeunload', () => {});
console.log('fetched, waiting for the process to end');
