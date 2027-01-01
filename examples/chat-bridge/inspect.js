/** the routes of the web inspector, doc/INSPECT.md: GET /ui the page, GET /inspect the snapshot, GET /inspect/chats a tab's sidebar */
import { CDP } from './cdp.js';
import { Chats } from './chats.js';
import { ACTIVE } from './sites.js';
import { PAGE } from './inspect-page.js';
import { convId, loadChats } from './store.js';
import { json } from './errors.js';
import { Response } from '../../lib/serve.js';

/* a web page that rebinds its own name to loopback sends that name */
export const localHost = host => /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host ?? '');

export const chatRows = chats => chats.map(r => ({ conversation: convId(r), site: r.site, title: r.title ?? null, url: r.url ?? null, session: r.session ?? null, created: r.created ?? null }));

/* the name of the site a page address belongs to, null for any other page */
export function siteOf(url, sites = ACTIVE) {
  const host = /^https?:\/\/([^/?#]+)/.exec(url ?? '')?.[1];
  return Object.keys(sites).find(n => sites[n].host == host) ?? null;
}

/* the page tabs of one browser, with what the bridge holds in them */
export function tabRows(tabs, pool) {
  const held = new Map();
  for(const [site, chats] of pool) for(const c of chats) held.set(c.targetId, { site, session: c.session ?? null, busy: !!c.busy, foreign: !!c.foreign });
  return tabs.map(t => ({ target: t.id, title: t.title, url: t.url, site: siteOf(t.url), bridge: held.get(t.id) ?? null }));
}

/* never starts a browser: only one that runs or is attached is asked for its tabs */
async function browserRows(bridge) {
  return Promise.all(
    bridge.browsers.map(async b => {
      const status = await b.find(),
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

/* is sidebar entry `c` the chat the tab has open? By address: a class name like "interactive" also says "active" */
export const isOpen = (c, url) => (c.href ? c.href.split(/[?#]/)[0] == url.split(/[?#]/)[0] : c.active);

/* the chats the sidebar of tab `target` shows; only of a browser that runs. Returns null for an unknown tab */
export async function tabChats(bridge, target) {
  for(const b of bridge.browsers) {
    const status = await b.find();
    if(!status || status.running === false) continue;
    const tab = (await b.tabs().catch(() => [])).find(t => t.id == target);
    const site = tab && siteOf(tab.url);
    if(!site || !tab.webSocketDebuggerUrl) continue;
    const cdp = new CDP();
    await cdp.open(tab.webSocketDebuggerUrl);
    try {
      const list = await new Chats(cdp, { ...ACTIVE[site], name: site }).list();
      return list.map(c => ({ title: c.title, url: c.href, id: c.id, active: isOpen(c, tab.url) }));
    } finally {
      cdp.close();
    }
  }
  return null;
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
  if(path != '/ui' && path != '/inspect' && path != '/inspect/chats' && path != '/inspect/cdp-stream') return null;
  if(!localHost(req.headers.get('host'))) return json({ error: { message: 'forbidden' } }, 403);
  if(path == '/ui') return new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });
  if(path == '/inspect/chats') {
    try {
      const data = await tabChats(ctx.bridge, new URL(req.url).searchParams.get('target'));
      return data ? json({ data }) : json({ error: { message: 'no such tab of a known site' } }, 404);
    } catch(e) {
      return json({ error: { message: e.message } }, 502);
    }
  }
  if(path == '/inspect/cdp-stream') return cdpStream();
  return json(await snapshot(ctx), 200, { 'cache-control': 'no-cache' });
}

/* server-sent events of CDP commands, for the inspector page (doc/INSPECT.md) */
async function cdpStream() {
  const { observeCDP } = await import('./cdp.js');
  const stream = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      const send = line => controller.enqueue(encoder.encode(`data: ${JSON.stringify(line)}\n\n`));
      const unobserve = observeCDP(send);
      send({ type: 'connected' });
      const cleanup = () => { unobserve(); controller.close(); };
      controller.signal.addEventListener('abort', cleanup);
      return cleanup;
    }
  });
  return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'connection': 'keep-alive' } });
}
