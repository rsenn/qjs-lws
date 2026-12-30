/* test-chats.js: chats.js against the fake site (test/chats-run.sh starts chrome and the site).
   qjsm test-chats.js CDP_PORT SITE_PORT */
import { Chats } from '../chats.js';
import { idIn } from '../chat-name.js';
import { fetch } from '../../../lib/fetch.js';
import { WebSocketStream } from '../../../lib/websocketstream.js';
import { ReadableStream } from '../../../lib/lws/streams.js';
import { URL } from '../../../lib/lws/url.js';
import { TextDecoder } from 'textcode';
import { exit, err } from 'std';

await 0; /* qjsm ends silently with status 0 on a throw before the first await */

const [cdpPort, sitePort] = [scriptArgs[1], scriptArgs[2]];
const sleep = ms => new Promise(r => setTimeout(r, ms));

class CDP {
  #id = 0;
  #pending = new Map();
  async open(url) {
    const { readable, writable } = await new WebSocketStream(url).opened;
    this.w = writable.getWriter();
    (async () => {
      const dec = new TextDecoder(), reader = readable.getReader();
      let buf = '';
      for(;;) {
        const { done, value } = await reader.read();
        if(done) break;
        buf += typeof value == 'string' ? value : dec.decode(value, { stream: true });
        let m;
        try { m = JSON.parse(buf); } catch(e) { continue; }
        buf = '';
        const p = this.#pending.get(m.id);
        if(p) { this.#pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); }
      }
    })();
  }
  send(method, params = {}) {
    const id = ++this.#id;
    return new Promise((resolve, reject) => { this.#pending.set(id, { resolve, reject }); this.w.write(JSON.stringify({ id, method, params })); });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if(r.exceptionDetails) throw new Error(r.exceptionDetails.text);
    return r.result.value;
  }
}

let fail = 0;
const t = (label, ok, extra) => { if(!ok) fail++; err.puts((ok ? 'ok   ' : 'FAIL ') + label + ' ' + (ok ? '' : JSON.stringify(extra)) + '\n'); };

const tab = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: 'PUT' })).json();
err.puts('tab ' + tab.id + '\n');
const cdp = new CDP();
err.puts(tab.webSocketDebuggerUrl + '\n');
await cdp.open(tab.webSocketDebuggerUrl);
err.puts('opened\n');
const site = { name: 'Fake', home: `http://localhost:${sitePort}/?names=1`, input: 'textarea' };
const chats = new Chats(cdp, site);

t('create', (await chats.create()).ok);
t('no chat open on the start page', (await chats.current()) === null);

/* send the first prompt like the bridge does: type, Enter */
await cdp.eval(`document.querySelector('textarea').focus()`);
await cdp.send('Input.insertText', { text: '[[pong]]' });
for(const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: type == 'keyDown' ? '\r' : undefined });
await sleep(1000);

const cur = await chats.current();
t('a chat is open after the first prompt', !!cur, cur);
t('list has one chat without designator', (await chats.list()).length == 1 && !(await chats.list())[0].designator, await chats.list());

const g = await chats.delete(cur.id);
t('delete of an undesignated chat is refused', !g.ok && /designator/.test(g.why), g);
const d = await chats.designate('qjs-lws');
t('designate', d.ok && idIn(d.title) === d.id, d);
const l = await chats.list();
t('list shows the designator', l[0]?.designator === d.id, l);
t('find by designator', (await chats.find(d.id))?.id === cur.id);
t('find by URL', (await chats.find(cur.href))?.id === cur.id);

/* the same designator with another name is another title, also when only the end differs */
for(const name of ['another name', 'a long name of a session, one', 'a long name of a session, two', 'a long name']) {
  const title = `${d.id} ${name}`, x = await chats.rename(d.id, title);
  t(`rename to "${name}"`, x.ok && (await chats.list())[0]?.title === title, [x, await chats.list()]);
}

await chats.create();
const s = await chats.select(d.id);
t('select by designator', s.ok && s.id === cur.id, s);

const r = await chats.delete(d.id);
t('delete a designated chat', r.ok, r);
t('sidebar is empty after the delete', (await chats.list()).length === 0);

/* qwen's sidebar (127.0.0.6): late, entries without address, rename in a dialog */
const qwen = new Chats(cdp, { name: 'Qwen', home: `http://127.0.0.6:${sitePort}/?names=1`, input: 'textarea' });
await qwen.create();
await cdp.eval(`document.querySelector('textarea').focus()`);
await cdp.send('Input.insertText', { text: '[[pong]]' });
for(const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: type == 'keyDown' ? '\r' : undefined });
await sleep(2000);

const q = await qwen.current();
t('qwen: list reads the id of an entry without address', (await qwen.list())[0]?.id === q?.id && (await qwen.list())[0]?.href === null, await qwen.list());
await cdp.send('Page.navigate', { url: q.href });
await sleep(300);
const p = await qwen.pin(q.id, true);
t('qwen: pin, with the sidebar still loading', p.ok, p);
t('qwen: pinning again is ok', (await qwen.pin(q.href.split('/').pop(), true)).ok);
const u = await qwen.pin(q.id, false);
t('qwen: unpin', u.ok, u);
const n = await qwen.designate('qwen');
t('qwen: rename through the dialog', n.ok, n);
await qwen.create();
await sleep(2000);
const sq = await qwen.select(n.id);
t('qwen: select by designator', sq.ok && sq.id === q.id, sq);
const dq = await qwen.delete(n.id);
t('qwen: delete', dq.ok, dq);

/* deepai's sidebar: the id is in data-session-id, the menu has a hidden "Delete" of a closed confirm box, and the real
   confirm button is in no dialog element */
const deep = new Chats(cdp, { name: 'DeepAI', home: `http://localhost:${sitePort}/deep`, input: 'textarea' });
await cdp.send('Page.navigate', { url: `http://localhost:${sitePort}/deep` });
await sleep(500);
await cdp.eval(`(() => {
  document.body.innerHTML = '<textarea></textarea><div style="visibility:hidden"><button>Delete</button></div>'
    + '<div class="chat-history-item-wrapper" data-session-id="ab12-cd34" style="width:200px;height:30px">deep-ab12 qjs<button class="chat-history-dots">...</button></div>'
    + '<div id="m" hidden><div role="menuitem">Delete</div></div><div id="box" hidden><button id="confirm-yes-btn">Delete</button></div>';
  const row = document.querySelector('.chat-history-item-wrapper'), m = document.getElementById('m'), box = document.getElementById('box');
  row.querySelector('button').onclick = () => (m.hidden = false);
  m.onclick = () => { m.hidden = true; box.hidden = false; };
  box.onclick = () => { row.remove(); box.hidden = true; };
})()`);
const dl = await deep.list();
t('deepai: the id comes from data-session-id', dl[0]?.id === 'ab12-cd34', dl);
const dd = await deep.delete('ab12-cd34', { force: true });
t('deepai: delete confirms with the visible button outside a dialog', dd.ok && (await deep.list()).length === 0, dd);

await fetch(`http://127.0.0.1:${cdpPort}/json/close/${tab.id}`);
if(fail) throw new Error(`test-chats: ${fail} failed`);
console.log('test-chats: ok');
exit(0);
