/* test-log.js: the logger module, run: qjsm test-log.js */
import assert from 'assert';
import fs from 'fs';
import process from 'process';
import { CDP } from './cdp.js';
import { serve } from '../../lib/serve.js';
import { setLog, logging, formatLine, formatTime, block, log } from './log.js';

await 0; /* qjsm ends silently with status 0 on a throw before the first await */

const FILE = 'test-log-tmp.log';
const time = new Date('2026-12-28T10:15:02.123Z');
/* the timestamp of the fixed time used below, in local time */
const T = formatTime(time);
assert(/^\d\d:15:02\.123$/.test(T));

/* off: nothing is written, no file is made */
fs.existsSync(FILE) && fs.unlinkSync(FILE);
assert.equal(logging(), false);
log('route', 'order', { sites: 'qwen' });
assert.equal(fs.existsSync(FILE), false);

/* formatLine: the value is quoted when it holds a blank, a quote, = or is empty; null and undefined are omitted */
assert.equal(formatLine(time, 'route', 'order', { axis: 'reliable' }), `${T} route order axis=reliable\n`);
assert.equal(formatLine(time, 'tab', 'waiting', { session: 'phalanx 1' }), `${T} tab waiting session="phalanx 1"\n`);
assert.equal(formatLine(time, 'chat', 'renamed', { title: 'a=b', ok: 1 }), `${T} chat renamed title="a=b" ok=1\n`);
assert.equal(formatLine(time, 'send', 'typed', { note: 'a "b" c' }), `${T} send typed note="a \\"b\\" c"\n`);
assert.equal(formatLine(time, 'send', 'typed', { note: '' }), `${T} send typed note=""\n`);
assert.equal(formatLine(time, 'send', 'typed', { note: 'a\nb' }), `${T} send typed note="a\\nb"\n`);
assert.equal(formatLine(time, 'chat', 'new', { tab: 'A1', x: null, y: undefined }), `${T} chat new tab=A1\n`);
assert.equal(formatLine(time, 'tab', 'closed'), `${T} tab closed\n`);
assert.equal(formatLine(time, 'error', 'site_down', {}), `${T} error site_down\n`);

/* payload lines go below the event, indented */
assert.equal(formatLine(time, 'http', '#1 > GET /x', {}, ['a', '| b']), `${T} http #1 > GET /x\n    a\n    | b\n`);

/* block(): 20 lines and 500 chars a line, all of it when verbose */
const long = Array.from({ length: 30 }, (_, i) => `l${i}`).join('\n');
assert.equal(block(long).length, 21);
assert.equal(block(long).at(-1), '... 10 more lines');
assert.equal(block('x'.repeat(600))[0], `${'x'.repeat(500)} ... 100 more chars`);
assert.deepEqual(block('a\nb', '| '), ['| a', '| b']);
setLog({ verbose: true });
assert.equal(block(long).length, 30);
setLog();

/* on: two setLog() calls append to one file, mode 600; compared without the time column */
assert.throws(() => setLog({ file: 'test-log-no-such-dir/x.log' }));
setLog({ file: FILE });
assert.equal(logging(), true);
log('route', 'order', { sites: 'qwen,gemini' });
setLog({ file: FILE });
log('tab', 'claimed', { target: 'A1' });
log('error', 'site_down', { message: 'connect ECONNREFUSED' });
const lines = fs.readFileSync(FILE, 'utf8').trim().split('\n').filter(l => !l.startsWith('----')).map(l => l.replace(/^\d{2}:\d{2}:\d{2}\.\d{3} /, ''));
assert.deepEqual(lines, ['route order sites=qwen,gemini', 'tab claimed target=A1', 'error site_down message="connect ECONNREFUSED"']);
assert.equal(fs.statSync(FILE).mode & 0o777, 0o600);

/* verbose: to stderr, then off again */
setLog({ verbose: true });
assert.equal(logging(), true);
log('route', 'order'); /* goes to stderr, harmless */
setLog();
assert.equal(logging(), false);

/* cdp events and their params only with --verbose. the server answers every request */
const PORT = 29417;
const server = serve({ port: PORT, hostname: '127.0.0.1', websocket: { message: (ws, m) => ws.send(JSON.stringify({ id: JSON.parse(m).id, result: {} })) }, fetch: (req, s) => void s.upgrade(req) });
async function traffic(options) {
  fs.existsSync(FILE) && fs.unlinkSync(FILE);
  setLog({ ...options, file: FILE });
  const cdp = new CDP();
  await cdp.open(`ws://127.0.0.1:${PORT}/devtools/page/T1`);
  await cdp.send('Input.insertText', { text: 'MARKER' });
  cdp.close();
  setLog();
  return fs.readFileSync(FILE, 'utf-8');
}
/* an uncaught failure can leave the server running or end with status 0: exit 1 ourselves */
try {
  assert.equal(await traffic(), '');
  const full = await traffic({ verbose: true });
  assert.ok(full.includes(' cdp #1 > Input.insertText target=T1\n    | {"text":"MARKER"}\n'));
  assert.ok(full.includes(' cdp #1 < ok target=T1\n'));
  await server.stop(true);
} catch(e) {
  console.log(e.message, e.stack);
  process.exit(1);
}

if(fs.existsSync(FILE)) fs.unlinkSync(FILE);
console.log('ok');
