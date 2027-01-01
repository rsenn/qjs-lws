/** the routes of the web inspector, doc/INSPECT.md: GET /ui the page, GET /inspect the snapshot */
import { CDP } from './cdp.js';
import { PAGE } from './inspect-page.js';
import { convId, loadChats } from './store.js';
import { json } from './errors.js';
import { Response } from '../../lib/serve.js';

/* a web page that rebinds its own name to loopback sends that name */
export const localHost = host => /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host ?? '');

export const chatRows = chats => chats.map(r => ({ conversation: convId(r), site: r.site, title: r.title ?? null, url: r.url ?? null, session: r.session ?? null, created: r.created ?? null }));

/* the page tabs of one browser, with what the bridge holds in them */
export function tabRows(tabs, pool) {
  const held = new Map();
  for(const [site, chats] of pool) for(const c of chats) held.set(c.targetId, { site, session: c.session ?? null, busy: !!c.busy, foreign: !!c.foreign });
  return tabs.map(t => ({ target: t.id, title: t.title, url: t.url, bridge: held.get(t.id) ?? null }));
}

/* never starts a browser: only one that runs or is attached is asked for its tabs */
async function browserRows(bridge) {
  return Promise.all(
    bridge.browsers.map(async b => {
      const status = b.status(),
        row = { cdp: b.key(), status, tabs: [] };
      if(!status || status.running === false) return row;
      try {
        row.tabs = tabRows(await b.tabs(), bridge.pool);
      } catch(e) {
        row.error = e.message;
      }
      return row;
    }),
  );
}

/* info() gives what only the server knows: build, pid, port, restarting, pending */
export async function snapshot({ bridge, clients, info }) {
  return {
    ...info(),
    clients: clients.list(),
    cdp: CDP.list(),
    browsers: await browserRows(bridge),
    conversations: chatRows(loadChats()),
    sites: bridge.providers().providers,
  };
}

/* the Response of an inspector path, null for any other */
export async function inspectRoute(ctx, req, path) {
  if(path != '/ui' && path != '/inspect') return null;
  if(!localHost(req.headers.get('host'))) return json({ error: { message: 'forbidden' } }, 403);
  if(path == '/ui') return new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });
  return json(await snapshot(ctx), 200, { 'cache-control': 'no-cache' });
}
