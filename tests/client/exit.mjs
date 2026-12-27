/* exit.mjs: a script that only fetches ends by itself; no exit() here */
import { args, fetch } from './harness.mjs';

await (await fetch(args[0] + '/echo')).text();

/* over before they began, neither may keep the script waiting */
const c = new AbortController(),
  aborted = fetch(args[0] + '/hold?id=exit', { signal: c.signal }).catch(() => {});

c.abort();
await aborted;
await fetch('http://255.255.255.255/').catch(() => {});

console.log('fetched, waiting for the process to end');
