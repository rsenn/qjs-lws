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
</style></head><body>
<h1>chat-bridge inspector</h1>
<div id="head">loading</div>
<div id="main"></div>
<script>
const el = (tag, text) => {
  const e = document.createElement(tag);
  if(text !== undefined) e.textContent = text;
  return e;
};
const secs = ms => (ms < 10000 ? ms + ' ms' : Math.round(ms / 1000) + ' s');
function table(title, columns, rows) {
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
  for(const [name] of columns) head.append(el('th', name));
  t.append(head);
  for(const r of rows) {
    const tr = el('tr');
    for(const [, get] of columns) {
      const v = get(r), td = el('td', v === null || v === undefined ? '' : String(v));
      td.title = td.textContent;
      tr.append(td);
    }
    t.append(tr);
  }
  wrap.append(t);
  box.append(wrap);
  return box;
}
const request = [['id', r => r.id], ['method', r => r.method], ['path', r => r.path], ['peer', r => r.peer], ['session', r => r.session], ['agent', r => r.agent]];
function render(s) {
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
    table('conversations', [['site', c => c.site], ['title', c => c.title], ['url', c => c.url], ['session', c => c.session], ['id', c => c.conversation]], s.conversations),
    table('sites', [['name', p => p.name], ['status', p => p.status]], s.sites)
  );
  document.getElementById('main').replaceChildren(...out);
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
</script></body></html>`;
