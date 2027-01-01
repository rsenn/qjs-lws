/* Tests of the cache sync against a stub tab. Usage: qjsm test-cache.js */
import * as std from 'std';
import * as os from 'os';

const dir = `/tmp/test-cache-${Math.floor(Math.random() * 1e9)}`;
std.setenv('HOME', dir);
os.mkdir(dir, 0o700);

/* store.js takes the directory from HOME when it loads */
const { syncChat } = await import('./cache.js');
const { branch, withJournal } = await import('./watch.js');
const { convId } = await import('./store.js');

let failed = 0,
  chats = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) == JSON.stringify(want);
  if(!ok) failed++;
  console.log(ok ? `ok   ${name}` : `FAIL ${name}: ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
};

const chat = n => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i}`, key: null }));
const record = (id = `chat-${++chats}-0001`) => ({ site: 'x', url: `https://x.test/c/${id}` });

/* a tab showing two turns of `all`, one scroll step moves by one. `leaveAt` steps later it is on another chat */
function tab(all, rec, { leaveAt = Infinity } = {}) {
  const t = {
    all,
    at: Math.max(0, all.length - 2),
    steps: 0,
    href: rec.url,
    site: { user: '.u' },
    async scroll(by) {
      if(by === undefined) return ((this.at = Math.max(0, this.all.length - 2)), true);
      const was = this.at;
      this.at = Math.max(0, this.at + Math.sign(by));
      if(++this.steps >= leaveAt) this.href = 'https://x.test/c/another-9999';
      this.atTop = this.at == 0;
      return was != this.at;
    },
    async readTurns() {
      return this.all.slice(this.at, this.at + 2);
    },
    async pageState() {
      return { href: this.href };
    }
  };
  return t;
}
const cached = rec => withJournal(convId(rec), j => ({ value: branch(j).map(t => (t.gap ? '|' : '') + t.text.slice(5)).join() }));

const r = record();
let t = tab(chat(4), r);
await syncChat(t, r);
eq('no cache: what is loaded is read, up to its top', [cached(r), t.steps, t.at], ['0,1,2,3', 3, 2]);

/* a site that loads older turns whenever its top is reached */
const e = record();
t = tab(chat(8).slice(4), e);
const step = t.scroll;
t.scroll = async function(by) {
  const moved = await step.call(this, by);
  if(by !== undefined && this.atTop) ((this.all = chat(8)), (this.at = 4));
  return moved;
};
await syncChat(t, e);
eq('older history the site loads is not followed', [cached(e).split(',').length < 8, t.steps], [true, 3]);

t = tab(chat(5), r);
await syncChat(t, r);
eq('one new turn on a screen of two: one step, until two agree', [cached(r), t.steps], ['0,1,2,3,4', 1]);

t = tab(chat(5), r);
await syncChat(t, r);
eq('the screen joins the cache: no scrolling', t.steps, 0);

t = tab(chat(12), r);
await syncChat(t, r);
eq('scrolled back only until it overlaps', [cached(r), t.steps < 10, t.at], ['0,1,2,3,4,5,6,7,8,9,10,11', true, 10]);

t = tab(chat(20).slice(16), r);
await syncChat(t, r);
eq('the cache is not loaded on the page: a gap', [cached(r), t.steps], ['0,1,2,3,4,5,6,7,8,9,10,11,|16,17,18,19', 3]);

const o = record();
await syncChat(tab(chat(2), o), o);
t = tab(chat(8).slice(4), o);
eq('scroll=0 and not joined: nothing is done', [await syncChat(t, o, { scroll: false }), cached(o), t.steps], [{ behind: true, incomplete: false }, '0,1', 0]);

const l = record();
await syncChat(tab(chat(2), l), l);
t = tab(chat(10), l, { leaveAt: 2 });
let code = null;
await syncChat(t, l).catch(e => (code = e.code));
eq('the tab leaves the chat: stopped, nothing written', [code, cached(l), t.steps], ['page_changed', '0,1', 2]);

t = tab(chat(10), l);
t.href = record().url;
code = null;
await syncChat(t, l).catch(e => (code = e.code));
eq('another chat in the tab: not scrolled', [code, t.steps], ['page_changed', 0]);

const n = { site: 'x', url: 'https://x.test/c/new' };
t = tab(chat(6), n);
await syncChat(t, n);
eq('no id in the address: no scroll back', [cached(n), t.steps], ['4,5', 0]);

const g = record();
await syncChat(tab(chat(4), g), g);
await syncChat(tab(chat(6), g), g, { growing: true });
eq('a turn still written stays out', cached(g), '0,1,2,3,4');

for(const d of [`${dir}/.cache/chat-bridge/watch`, `${dir}/.cache/chat-bridge`, `${dir}/.cache`, dir]) {
  for(const f of os.readdir(d)[0]) if(f[0] != '.') os.remove(`${d}/${f}`);
  os.remove(d);
}
console.log(failed ? `${failed} failed` : 'all passed');
if(failed) std.exit(1);
