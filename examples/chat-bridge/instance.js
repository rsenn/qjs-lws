/**
 * instance: the chat-bridge that already runs: its build time, its port, and requests to it. See doc/DESIGN.md,
 * "One running bridge". quickjs only.
 */
import { stat, readdir, setTimeout, clearTimeout } from 'os';
import { loadFile, open } from 'std';

/** newest modification time (ms) of the .js files beside this module and of `script` */
export function buildTime(script) {
  const dir = import.meta.url.replace(/^file:\/\//, '').replace(/\/?[^/]*$/, '') || '.';
  const names = readdir(dir)[0].filter(n => n.endsWith('.js') && !n.startsWith('test-'));

  return Math.max(...[...names.map(n => `${dir}/${n}`), script].map(p => stat(p)[0]?.mtime ?? 0));
}

/** remembers where `serve` listens */
export function saveServe(file, port, pid) {
  const f = open(file, 'w');

  f?.puts(JSON.stringify({ port, pid }));
  f?.close();
}

/** the port of the last serve, null if none was recorded */
export function savedPort(file) {
  try {
    return JSON.parse(loadFile(file)).port ?? null;
  } catch(e) {
    return null;
  }
}

/** JSON answer of the bridge on `port`, a POST if there is a body. null: nothing answers within `ms` */
export async function call(port, path, body = null, ms = 3000) {
  let timer;
  const request = (async () => {
    const r = await fetch(`http://127.0.0.1:${port}/v1${path}`, body ? { method: 'POST', headers: { 'x-chat-bridge-cli': '1' }, body: JSON.stringify(body) } : {});

    return await r.json();
  })().catch(() => null);
  const late = new Promise(r => (timer = setTimeout(() => r(null), ms)));
  const answer = await Promise.race([request, late]);

  clearTimeout(timer);
  return answer;
}

/** what runs on `port`: its /v1/version, { old: true } for a bridge without one, null for no bridge */
export async function running(port) {
  const v = await call(port, '/version');

  if(v?.source == 'chat-bridge') return v;
  return v && (await call(port, '/health'))?.source == 'chat-bridge' ? { old: true } : null;
}

/** true if a command given `o` means the browser of the bridge `v` (only options the person typed count) */
export const sameBrowser = (o, v) => ['port', 'host', 'profile'].every(k => !o.given.has(k) || String(o[k]) == String(v.browser?.[k]));
