import { foldRows } from './cdp-view.js';

/** the page of the web inspector (doc/INSPECT.md). Everything from the snapshot goes in as textContent */
export const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>chat-bridge</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
:root { color-scheme: light dark; }
body { font: 13px/1.4 system-ui, sans-serif; margin: 1em; }
h1 { font-size: 16px; margin: 0; }
h2 { font-size: 14px; margin: 1.2em 0 .3em; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: 2px 10px 2px 0; border-bottom: 1px solid #8884; white-space: nowrap; max-width: 40em; overflow: hidden; text-overflow: ellipsis; }
th { font-weight: 600; opacity: .7; }
#head { opacity: .7; }
.empty { opacity: .5; }
td.history { white-space: normal; max-width: none; padding-left: 2em; }
ul { list-style: none; margin: 0; padding-left: 1.8em; }
.tree > div { margin: .2em 0; }
#panes { display: flex; flex-wrap: wrap; gap: .6em; margin-top: .6em; }
#panes > section { flex: 1 1 28em; min-width: 0; }
.log { height: 40vh; overflow: auto; resize: vertical; border: 1px solid #8884; padding: 0 .4em; font: 11px/1.35 ui-monospace, monospace; }
.log > div { white-space: pre-wrap; overflow-wrap: anywhere; border-bottom: 1px solid #8882; }
#panes > section:first-child { flex-basis: 100%; }
#log-cdp > div { cursor: pointer; border-left: 3px solid transparent; padding-left: 4px; }
#log-cdp .line { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#log-cdp .line span { margin-right: 1ch; }
#log-cdp .t, #log-cdp .tab, #log-cdp .reply { opacity: .6; }
#log-cdp .kind { display: inline-block; min-width: 6ch; font-weight: 600; }
#log-cdp .times { font-weight: 700; color: #d33; }
#log-cdp > .loop { border-left-color: #d33; }
#log-cdp > .scroll-kind { background: #f902; }
#log-cdp > .failed { color: #d33; }
#log-cdp pre { margin: 0 0 .3em; white-space: pre-wrap; overflow-wrap: anywhere; cursor: auto; }
.turn { white-space: pre-wrap; overflow-wrap: anywhere; margin: .3em 0; }
button { font: inherit; background: none; border: none; color: inherit; cursor: pointer; padding: 0; }
</style></head><body>
<h1>chat-bridge inspector</h1>
<div id="head">loading</div>
<div id="panes">
<section><h2>CDP commands and replies</h2><div class="log" id="log-cdp"></div></section>
<section><h2>OpenAI clients</h2><div class="log" id="log-http"></div></section>
<section><h2>other events</h2><div class="log" id="log-other"></div></section>
</div>
<div id="main"></div>
<script>
const el = (tag, text) => {
  const e = document.createElement(tag);
  if(text !== undefined) e.textContent = text;
  return e;
};
const secs = ms => (ms < 10000 ? ms + ' ms' : Math.round(ms / 1000) + ' s');
/* expanded conversations: id -> { turns, more, error, loading }. Outlives the polls */
const open = new Map();
let last = null;
async function load(id) {
  const h = open.get(id);
  h.loading = true;
  h.error = null;
  render(last);
  try {
    const after = h.turns.length ? '&after=' + encodeURIComponent(h.turns[0].id) : '';
    const r = await fetch('v1/conversations/' + encodeURIComponent(id) + '/items?limit=100' + after);
    const body = await r.json();
    if(!r.ok) throw new Error(body.error?.message ?? 'HTTP ' + r.status);
    h.turns.unshift(...body.data.reverse());
    h.more = body.has_more;
    h.warning = r.headers.get('x-chat-bridge-warning');
  } catch(e) {
    h.error = e.message;
  }
  h.loading = false;
  render(last);
}
function toggle(id) {
  if(open.delete(id)) return render(last);
  open.set(id, { turns: [] });
  load(id);
}
function history(id) {
  const h = open.get(id),
    td = el('td');
  td.className = 'history';
  if(h.warning) td.append(el('div', h.warning));
  if(h.more && !h.loading) {
    const b = el('button', 'load older');
    b.onclick = () => load(id);
    td.append(b);
  }
  for(const t of h.turns) {
    const d = el('div');
    d.className = 'turn';
    d.append(el('b', t.role + ': '), el('span', t.content.map(c => c.text).join('')));
    td.append(d);
  }
  if(h.loading) td.append(el('div', 'reading'));
  else if(h.error) td.append(el('div', h.error));
  else if(!h.turns.length) td.append(el('div', 'no turns'));
  return td;
}
/* sidebars by tab: target -> { url, chats, error, loading }. Outlives the polls */
const sidebars = new Map(),
  closed = new Set();
async function loadSidebar(t) {
  const s = { url: t.url, loading: true };
  sidebars.set(t.target, s);
  try {
    const r = await fetch('inspect/chats?target=' + encodeURIComponent(t.target));
    const body = await r.json();
    if(!r.ok) throw new Error(body.error?.message ?? 'HTTP ' + r.status);
    s.chats = body.data;
  } catch(e) {
    s.error = e.message;
  }
  s.loading = false;
  render(last);
}
function tree(tabs) {
  const box = el('section');
  box.className = 'tree';
  box.append(el('h2', 'tabs and chats (' + tabs.length + ')'));
  for(const t of tabs) {
    const node = el('div'),
      shut = closed.has(t.target),
      b = el('button', (shut ? '\u25b8 ' : '\u25be ') + t.site + ': ' + t.title);
    b.className = 'node';
    b.onclick = () => {
      if(closed.delete(t.target)) sidebars.delete(t.target);
      else closed.add(t.target);
      render(last);
    };
    node.append(b);
    if(!shut) {
      if(sidebars.get(t.target)?.url !== t.url) loadSidebar(t);
      const s = sidebars.get(t.target),
        ul = el('ul');
      for(const c of s.chats ?? []) {
        const li = el('li'),
          name = el(c.active ? 'b' : 'span', c.title || '(no title)');
        li.title = c.url ?? '';
        li.append(name);
        ul.append(li);
      }
      if(s.loading) ul.append(el('li', 'reading'));
      else if(s.error) ul.append(el('li', s.error));
      else if(!s.chats.length) ul.append(el('li', 'no chats shown (sidebar closed or not loaded)'));
      node.append(ul);
    }
    box.append(node);
  }
  return box;
}
/* expand gives a row's id: the row then has a triangle that opens its history */
function table(title, columns, rows, expand) {
  const box = el('section');
  box.append(el('h2', title + ' (' + rows.length + ')'));
  if(!rows.length) {
    const p = el('div', 'none');
    p.className = 'empty';
    box.append(p);
    return box;
  }
  const t = el('table'), head = el('tr'), wrap = el('div');
  wrap.className = 'scroll';
  if(expand) head.append(el('th'));
  for(const [name] of columns) head.append(el('th', name));
  t.append(head);
  for(const r of rows) {
    const tr = el('tr'),
      id = expand && expand(r);
    if(expand) {
      const td = el('td'),
        b = el('button', open.has(id) ? '\u25be' : '\u25b8');
      b.className = 'toggle';
      b.onclick = () => toggle(id);
      td.append(b);
      tr.append(td);
    }
    for(const [, get] of columns) {
      const v = get(r), td = el('td', v === null || v === undefined ? '' : String(v));
      td.title = td.textContent;
      tr.append(td);
    }
    t.append(tr);
    if(expand && open.has(id)) {
      const row = el('tr'),
        td = history(id);
      td.colSpan = columns.length + 1;
      row.append(td);
      t.append(row);
    }
  }
  wrap.append(t);
  box.append(wrap);
  return box;
}
const request = [['id', r => r.id], ['method', r => r.method], ['path', r => r.path], ['peer', r => r.peer], ['session', r => r.session], ['agent', r => r.agent]];
function render(s) {
  last = s;
  document.getElementById('head').textContent =
    'pid ' + s.pid + ', port ' + s.port + ', build ' + s.build + ', ' + s.pending + ' pending' + (s.restarting ? ', restarting' : '');
  const out = [
    table('requests in flight', [...request, ['stream', r => (r.streaming ? 'yes' : '')], ['age', r => secs(r.ms)]], s.clients.active),
    table('finished requests', [...request, ['status', r => r.status], ['took', r => secs(r.ms)]], s.clients.recent),
    table('CDP connections', [['target', c => c.target], ['age', c => secs(c.age)], ['sent', c => c.sent], ['unanswered', c => c.pending]], s.cdp)
  ];
  for(const b of s.browsers)
    out.push(table('tabs of ' + b.cdp + (b.error ? ': ' + b.error : b.status ? '' : ': not started'), [
      ['title', t => t.title], ['url', t => t.url], ['site', t => t.bridge && t.bridge.site], ['session', t => t.bridge && t.bridge.session],
      ['state', t => t.bridge && (t.bridge.busy ? 'busy' : 'idle')], ['target', t => t.target]], b.tabs));
  out.push(
    tree(s.browsers.flatMap(b => b.tabs).filter(t => t.site)),
    table('conversations', [['site', c => c.site], ['title', c => c.title], ['url', c => c.url], ['session', c => c.session], ['id', c => c.conversation]], s.conversations, c => c.conversation),
    table('sites', [['name', p => p.name], ['status', p => p.status]], s.sites)
  );
  /* an unchanged section stays, so a selection in a history outlives the poll */
  const main = document.getElementById('main'),
    old = [...main.children];
  main.replaceChildren(...out.map((n, i) => (old[i] && old[i].isEqualNode(n) ? old[i] : n)));
}
async function poll() {
  try {
    const r = await fetch('inspect');
    if(!r.ok) throw new Error('HTTP ' + r.status);
    render(await r.json());
  } catch(e) {
    document.getElementById('head').textContent = 'no answer from the bridge: ' + e.message;
  }
  setTimeout(poll, 2000);
}
poll();
let seq = 0;
${foldRows}
/* the rows of the CDP pane, and those still waiting for their reply, by tab and command id */
const rows = [],
  waiting = new Map();
const siteName = target => (last?.browsers ?? []).flatMap(b => b.tabs).find(t => t.target === target)?.site ?? String(target).slice(0, 4);
function paint(r) {
  const line = el('div'),
    span = (cls, text) => {
      const s = el('span', text);
      s.className = cls;
      line.append(s);
    };
  line.className = 'line';
  span('t', r.time);
  span('tab', siteName(r.target));
  if(r.rep > 1 || r.n > 1) span('times', (r.n > 1 ? '\u00d7' + r.n : '') + (r.rep > 1 ? ' \u21bb' + r.rep : ''));
  span('kind', r.kind);
  span('what', r.what);
  if(r.reply !== undefined) span('reply', '\u2192 ' + r.reply);
  r.el.replaceChildren(line);
  if(r.shown) r.el.append(el('pre', r.full + (r.replyFull ? '\\n\u2192 ' + r.replyFull : '')));
  r.el.className = [r.kind === 'scroll' && 'scroll-kind', r.failed && 'failed', (r.period || r.n > 1) && 'loop'].filter(Boolean).join(' ');
}
function addCdp(box, e) {
  const id = e.target + ' ' + e.id;
  if(e.reply !== undefined) {
    const r = waiting.get(id);
    waiting.delete(id);
    if(!r) return;
    r.reply = e.reply;
    r.replyFull = e.full;
    r.failed = e.failed;
    return paint(r);
  }
  const row = { ...e, n: 1, rep: 1, el: el('div') };
  row.el.onclick = ev => {
    if(ev.target.tagName === 'PRE') return;
    row.shown = !row.shown;
    paint(row);
  };
  if(e.id !== undefined) waiting.set(id, row);
  box.append(row.el);
  paint(row);
  rows.push(row);
  for(const [gone, kept] of foldRows(rows)) {
    gone.el.remove();
    for(const [k, v] of waiting) if(v === gone) waiting.set(k, kept);
    Object.assign(kept, { time: gone.time, id: gone.id });
    paint(kept);
  }
  while(rows.length > 500) rows.shift().el.remove();
}
async function follow() {
  try {
    const r = await fetch('inspect/log?after=' + seq);
    if(!r.ok) throw new Error('HTTP ' + r.status);
    const body = await r.json();
    /* a restarted bridge counts from the start again */
    const again = body.seq < seq;
    seq = body.seq;
    for(const [name, lines] of Object.entries(body.panes)) {
      const box = document.getElementById('log-' + name);
      if(again) {
        box.replaceChildren();
        if(name === 'cdp') rows.length = 0;
      }
      for(const line of lines) {
        if(typeof line === 'string') box.append(el('div', line));
        else addCdp(box, line);
      }
      while(box.childElementCount > 500) box.firstElementChild.remove();
      if(lines.length) box.scrollTop = box.scrollHeight;
    }
  } catch(e) {}
  setTimeout(follow, 1000);
}
follow();
</script></body></html>`;
