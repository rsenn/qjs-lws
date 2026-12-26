/* harness.mjs: what differs between qjsm, bun and node, and the test runner.

   a test file is started as  RUNTIME file.mjs URL CONTROL [name filter] */
/* qjsm has Bun and process globals of its own, only it has scriptArgs */
const qjs = typeof globalThis.scriptArgs != 'undefined';

export const runtime = qjs ? 'qjsm' : globalThis.Bun ? 'bun' : 'node';
export const args = qjs ? scriptArgs.slice(1) : process.argv.slice(2);
export const fetch = qjs ? (await import('../../lib/fetch.js')).fetch : globalThis.fetch;

const std = qjs ? await import('std') : null;

export const exit = code => (qjs ? std.exit(code) : process.exit(code));
export const base = args[0],
  control = args[1],
  filter = args[2];

export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const ctl = async path => (await fetch(control + path, { keepAlive: false })).json();

export function assert(cond, message) {
  if(!cond) throw new Error(message ?? 'assertion failed');
}

export const equal = (a, b, message) => assert(a === b, `${message ?? 'not equal'}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`);

/* rejects when p has not settled after ms, so a hang is a failure */
export function within(ms, p, what = 'operation') {
  let timer;

  return Promise.race([p, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`${what}: nothing after ${ms} ms`)), ms)))]).finally(() => clearTimeout(timer));
}

/* the error a promise rejects with; fails when it resolves */
export async function fails(ms, p, what) {
  try {
    await within(ms, p, what);
  } catch(e) {
    assert(!/nothing after/.test(e.message), e.message);
    return e;
  }

  throw new Error(`${what}: did not fail`);
}

/* tests: [{ id, name, fn, ms }] ; one line each, exit status 1 on a failure */
export async function run(tests, { reset = () => ctl('/reset') } = {}) {
  let failed = 0;

  for(const { id, name, fn, ms = 10000 } of tests) {
    if(filter && !`${id} ${name}`.includes(filter)) continue;

    await reset();

    const t0 = Date.now();
    let note, error;

    try {
      note = await within(ms, Promise.resolve().then(fn), 'test');
    } catch(e) {
      error = e;
      failed++;
    }

    console.log(`${error ? 'FAIL' : 'ok  '} ${runtime.padEnd(4)} ${id.padEnd(3)} ${name} (${Date.now() - t0} ms)${error ? ': ' + error.message : note ? ': ' + note : ''}`);
  }

  console.log(`${runtime}: ${failed} failed`);
  return failed;
}
