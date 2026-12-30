/* which login of a site is signed in, and the quota of each (doc/PLANNER.md, "Logins"). No imports; times are ms.
   `state` is { [site]: { current, seen: { [id]: { name, seen, block: { until, message } | null } } } } */

/* page-side: { id, name } of the signed-in qwen account, null signed out; the token's user id and the sidebar name */
export const QWEN_LOGIN = `(() => { try {
  const part = (localStorage.getItem('token') ?? '').split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
  return { id: String(JSON.parse(atob(part)).id), name: document.querySelector('.user-menu-btn-text')?.textContent.trim() ?? null };
} catch { return null; } })()`;

/* the id a login goes by outside the page: eight hex digits of its hash (FNV-1a), never the raw value */
export function loginId(raw) {
  let h = 0x811c9dc5;
  for(const c of String(raw)) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}

const of = (state, site) => (state[site] ??= { current: null, seen: {} });

/* `id` is signed in on `site` */
export function seen(state, site, { id, name }, now) {
  const s = of(state, site);
  s.current = id;
  s.seen[id] = { block: null, ...s.seen[id], name: name ?? s.seen[id]?.name ?? null, seen: now };
}

/* the login `id` of `site` is out of quota until `until` */
export function block(state, site, id, { until, message }, now) {
  const s = of(state, site);
  (s.seen[id] ??= { name: null, seen: now }).block = { until, message };
}

export function blockOf(state, site, id, now) {
  const b = state[site]?.seen[id]?.block;
  return b && b.until > now ? b : null;
}

/* what the login `id`, now signed in, makes of the site's cooldown ({ until, kind, login } or null):
   { block } it is out of quota itself, { drop: true } the cooldown was another login's, null leave it */
export function judge(state, site, id, cooldown, now) {
  if(!id) return null;
  const b = blockOf(state, site, id, now);
  if(b) return { block: b };
  return cooldown?.kind == 'rate_limit' && cooldown.login && cooldown.login != id ? { drop: true } : null;
}

/* the logins of `site` as GET /v1/limits shows them */
export function list(state, site, now) {
  const s = state[site];
  return Object.entries(s?.seen ?? {}).map(([id, l]) => {
    const b = blockOf(state, site, id, now);
    return { login: id, name: l.name, current: id == s.current, limited: !!b, reset_at: b ? Math.floor(b.until / 1000) : null };
  });
}

/* the login signed in on the page of `cdp`, by the site's `probe`: { id, name } or null */
export async function readLogin(cdp, probe) {
  const raw = await cdp.eval(probe);
  return raw?.id ? { id: loginId(raw.id), name: raw.name ?? null } : null;
}

/* the logins of one bridge, kept in `stats.data.logins`. `bridge` gives recheck() its tabs and cooldowns */
export class Logins {
  constructor(stats, { sites, clock = () => Date.now() }) {
    Object.assign(this, { stats, sites, clock });
  }

  get state() {
    return (this.stats.data.logins ??= {});
  }

  current(site) {
    return this.state[site]?.current ?? null;
  }

  /* whether a chat recorded under `was` is another login's than `is` */
  other(was, is) {
    return !!(was && is && was != is);
  }

  /* reads who is signed in on the tab of `cdp`; null where the site has no probe or nothing is told */
  async identify(site, cdp) {
    const probe = this.sites[site]?.login;
    const login = probe ? await readLogin(cdp, probe).catch(() => null) : null;
    if(!login) return null;
    seen(this.state, site, login, this.clock());
    this.stats.save();
    return login.id;
  }

  /* a quota refusal carries the login it hit */
  mark(e, id) {
    if(e.kind == 'rate_limit' && id) e.login = id;
  }

  refused(site, e, id) {
    if(e.kind != 'rate_limit' || !id) return;
    this.mark(e, id);
    block(this.state, site, id, { until: this.clock() + (e.retry ?? 900) * 1000, message: e.message }, this.clock());
    this.stats.save();
  }

  /* the login in a tab of the site, null without one; never starts a browser for it */
  async probe(site, bridge) {
    const browser = bridge.browserStatus();
    if(!browser || browser.running === false) return null;
    const tab = (await bridge.tabs()).find(t => bridge.siteOf(t)?.[0] == site);
    if(!tab) return null;
    const chat = await bridge.attach(tab, this.sites[site]);
    try {
      return await this.identify(site, chat.cdp);
    } finally {
      chat.cdp.close(); /* the tab stays open */
    }
  }

  /* the entries of GET /v1/limits, who is signed in read first */
  async report(bridge, limiter, sites) {
    for(const [name] of sites) await this.recheck(name, bridge, true);
    return limiter.list(sites).map(e => ({ ...e, login: this.current(e.site), logins: list(this.state, e.site, this.clock()) }));
  }

  /* brings the cooldown of `site` up to who is signed in now; `always`: also with nothing to lift or to add */
  async recheck(site, bridge, always = false) {
    if(!this.sites[site]?.login) return;
    const blocked = list(this.state, site, this.clock()).some(l => l.limited);
    if(!always && !blocked && !bridge.cooldown.has(site)) return;
    const id = await this.probe(site, bridge).catch(() => null);
    const c = bridge.cooling(site);
    const verdict = judge(this.state, site, id, c && { kind: c.err.kind, login: c.err.login }, this.clock());
    if(verdict?.drop) bridge.uncool(site);
    else if(verdict?.block) bridge.cool(site, verdict.block, id);
  }
}
