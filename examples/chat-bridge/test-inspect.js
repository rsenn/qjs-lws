/** the inspector: qjsm test-inspect.js */
import { Clients } from './clients.js';
import { chatRows, inspectRoute, isOpen, localHost, siteOf, tabRows } from './inspect.js';
import { CDP } from './cdp.js';
import { Browser } from './browsers.js';
import { LogPanes } from './inspect-log.js';
import { cdpEntry, cdpSummary, cdpReply, foldRows } from './cdp-view.js';

await 0; /* qjsm ends silently with status 0 on a throw before the first await */

let failed = 0;
const eq = (got, want, what) => {
  if(JSON.stringify(got) !== JSON.stringify(want)) {
    failed++;
    console.log(`FAIL ${what}: ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
  }
};
const req = (path, headers = {}) => ({ method: 'GET', url: `http://127.0.0.1:1${path}`, headers: new Map(Object.entries(headers)) });

let time = 0;
const clients = new Clients(() => (time += 5));
const end = clients.begin(req('/v1/models', { 'user-agent': 'x', 'x-session-name': 's' }), { address: '127.0.0.1', port: 9 });
eq(clients.list().active.map(r => [r.path, r.peer, r.session]), [['/v1/models', '127.0.0.1:9', 's']], 'in flight');
end(200);
end(500);
eq([clients.list().active.length, clients.list().recent.map(r => r.status)], [0, [200]], 'finished once');
clients.begin(req('/inspect'))(200);
eq(clients.list().recent.length, 1, 'own polls are not listed');
for(let i = 0; i < 60; i++) clients.begin(req('/x'))(200);
eq(clients.list().recent.length, 50, 'only the last ones are kept');

const res = type => ({ status: 200, headers: new Map([['content-type', type]]) });
const streamed = new Clients(),
  r = req('/v1/chat/completions');
await streamed.track(async () => res('text/event-stream'))(r);
eq(streamed.list().active.map(x => x.streaming), [true], 'a stream stays listed');
r.ended();
eq([streamed.list().active.length, streamed.list().recent[0].status], [0, 200], 'until it ends');
await streamed.track(async () => res('application/json'))(req('/a'));
eq(streamed.list().active.length, 0, 'a plain reply ends at once');

eq(['127.0.0.1:18123', 'localhost', 'evil.example:80', null].map(localHost), [true, true, false, false], 'host check');
eq(tabRows([{ id: 'a', title: 't', url: 'u' }], new Map([['kimi', [{ targetId: 'a', busy: true }]]])), [{ target: 'a', title: 't', url: 'u', site: null, bridge: { site: 'kimi', session: null, busy: true, foreign: false } }], 'a tab of the bridge');
eq([siteOf('https://gemini.google.com/app/1'), siteOf('https://example.com/'), siteOf('about:blank')], ['gemini', null, null], 'the site of a tab');
eq([isOpen({ href: 'https://a/app/1', active: true }, 'https://a/app/2'), isOpen({ href: 'https://a/app/2' }, 'https://a/app/2?pli=1'), isOpen({ href: null, active: true }, 'u')], [false, true, true], 'the open chat');
eq(chatRows([{ site: 'kimi', url: 'https://www.kimi.com/chat/x' }])[0].title, null, 'a chat record');
eq(CDP.list(), [], 'no connection');
eq(await new Browser({ host: '127.0.0.1', port: 1, profile: '/nonexistent' }).find(), null, 'no browser is started to look');

eq(await inspectRoute({}, req('/models'), '/models'), null, 'other paths pass');
eq((await inspectRoute({}, req('/ui', { host: 'evil.example' }), '/ui')).status, 403, 'foreign host');
const page = await inspectRoute({}, req('/ui', { host: 'localhost:1' }), '/ui');
eq((await page.text()).includes('chat-bridge inspector'), true, 'the page');

let at = 0;
const logs = new LogPanes(() => at);
eq(logs.watched(), false, 'nobody looks');
logs.event('cdp', 'c1\n');
logs.event('http', 'h1\n');
logs.event('tab', 't1\n');
eq(logs.since(0).panes, { cdp: ['c1'], http: ['h1'], other: ['t1'] }, 'an event per pane');
eq(logs.watched(), true, 'somebody looks');
at = 6000;
eq(logs.watched(), false, 'and stopped');
eq(logs.since(2).panes, { cdp: [], http: [], other: ['t1'] }, 'only the newer ones');
eq(logs.since(99).panes.cdp, ['c1'], 'a number from before a restart');
logs.event('cdp', 'x'.repeat(5000));
eq(logs.since(3).panes.cdp[0].length < 4050, true, 'a long one is cut');
for(let i = 0; i < 600; i++) logs.event('route', 'r');
eq(logs.since(0).panes.other.length, 500, 'only the last events stay');

/* the lines of the CDP pane */
const scroll = "(() => { const e = x; const at = e.scrollTop;\n e.scrollTop = false ? e.scrollHeight : Math.max(0, at + e.clientHeight * -0.5);\n return 1; })()";
eq(cdpSummary('Runtime.evaluate', { expression: scroll }), { kind: 'scroll', what: 'chat by -0.5 screens' }, 'a scroll through the chat');
eq(cdpSummary('Runtime.evaluate', { expression: '[...document.querySelectorAll("textarea.in")].find(e => e)' }), { kind: 'read', what: 'textarea.in' }, 'a read');
eq(cdpSummary('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 1, y: 2, deltaY: -300 }), { kind: 'scroll', what: 'wheel -300 at 1,2' }, 'the wheel');
eq(cdpReply({ result: { type: 'boolean', value: true } }), 'true', 'a value');
const sent = cdpEntry('10:00:00.000', { event: '#7 > Page.navigate', fields: { target: 'T' }, payload: ['| {"url":"about:blank"}'] });
eq([sent.id, sent.kind, sent.what], [7, 'nav', 'about:blank'], 'a command');
const got = cdpEntry('10:00:00.001', { event: '#7 < err', fields: { target: 'T' }, payload: ['| {"message":"gone"}'] });
eq([got.id, got.reply, got.failed], [7, 'gone', true], 'its reply');
logs.event('cdp', '10:00:00.000 cdp x\n', { event: 'close', fields: { target: 'T' } });
eq(logs.since(0).panes.cdp.at(-1).what, 'close', 'the pane takes entries');

/* loops fold */
const fold = keys => {
  const rows = [];
  for(const key of keys) {
    rows.push({ key, n: 1, rep: 1 });
    foldRows(rows);
  }
  return rows.map(r => `${r.key}${r.n}x${r.rep}`).join(' ');
};
eq(fold('aaaa'), 'a4x1', 'the same command');
eq(fold('xabcabcabc'), 'x1x1 a1x3 b1x1 c1x1', 'a cycle');
eq(fold('aabaabaab'), 'a2x3 b1x1', 'a cycle with a repeat inside');
eq(fold('ababac'), 'a1x2 b1x1 a1x1 c1x1', 'a cycle that ends');
eq(fold('abababbb'), 'a1x3 b1x1 b2x1', 'a repeat after a cycle');

/* the page's script is valid JavaScript */
const { PAGE } = await import('./inspect-page.js');
new Function(PAGE.split('<script>')[1].split('</script>')[0]);

console.log(failed ? `${failed} failed` : 'test-inspect: ok');
if(failed) throw new Error('test-inspect');
