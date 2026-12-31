/* which login of a site is signed in, the quota of each and which profile to use (doc/PLANNER.md, "Logins",
   "Rotating logins"). Times are ms.
   `state` is { [site]: { current, seen: { [id]: { name, seen, block: { until, message } | null } }, profile, profiles: { [dir]: id } } } */
import { log } from './log.js';
import { SiteRefusal } from './errors.js';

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
    const profile = Object.keys(s.profiles ?? {}).find(p => s.profiles[p] == id) ?? null;
    return { login: id, name: l.name, profile, current: id == s.current, limited: !!b, reset_at: b ? Math.floor(b.until / 1000) : null };
  });
}

/* the profile a site moves to: the one it is in while its login has quota, else the first that has, else the one
   that frees first. untilOf(profile): 0 free, else when it is again (Infinity: signed out) */
export function pick(profiles, current, untilOf) {
  if(!untilOf(current)) return current;
  return profiles.find(p => !untilOf(p)) ?? profiles.reduce((a, p) => (untilOf(p) < untilOf(a) ? p : a), current);
}

/* the login signed in on the page of `cdp`, by the site's `probe`: { id, name } or null */
export async function readLogin(cdp, probe) {
  const raw = await cdp.eval(probe);
  return raw?.id ? { id: loginId(raw.id), name: raw.name ?? null } : null;
}

/* the logins of one bridge, kept in `stats.data.logins`. `bridge` gives recheck() its tabs and cooldowns */
export class Logins {
  /* `profiles`: the browser profiles; with several, a site without a probe counts its profile as the login */
  constructor(stats, { sites, profiles = [], clock = () => Date.now() }) {
    Object.assign(this, { stats, sites, profiles, clock });
  }

  get rotating() {
    return this.profiles.length > 1;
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

  out = new Map(); /* 'site profile' -> until (ms), a profile that was signed out */

  /* the profile `site` is in, undefined: the first one */
  profile(site) {
    return this.state[site]?.profile;
  }

  /* when the login last seen in `profile` has quota again, 0: now, or nobody seen there yet */
  until(site, profile) {
    const out = this.out.get(`${site} ${profile}`);
    if(out > this.clock()) return Infinity;
    const id = this.state[site]?.profiles?.[profile];
    return (id && blockOf(this.state, site, id, this.clock())?.until) || 0;
  }

  /* whether another profile than the one `site` is in has quota */
  spare(site, profiles, current) {
    return profiles.some(p => p != current && !this.until(site, p));
  }

  /* reads who is signed in on the tab of `cdp`, in the browser of `profile`; null where the site has no probe or
     nothing is told */
  async identify(site, cdp, profile) {
    const probe = this.sites[site]?.login;
    const login = probe ? await readLogin(cdp, probe).catch(() => null) : this.rotating && profile ? { id: loginId(profile), name: null } : null;
    if(!login) return null;
    seen(this.state, site, login, this.clock());
    if(profile) (this.state[site].profiles ??= {})[profile] = login.id;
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

  /* the login in a tab of the site, null without one; `open`: starts the browser and a tab if need be */
  async probe(site, bridge, open = false) {
    const on = bridge.browser(site);
    const status = on.status();
    if(!open && (!status || status.running === false)) return null;
    const tab = (await bridge.tabs(site)).find(t => bridge.siteOf(t)?.[0] == site);
    if(!tab && !open) return null;
    const chat = tab ? await bridge.attach(tab, this.sites[site]) : await bridge.fresh(site);
    try {
      if(!tab) await chat.waitInput();
      return await this.identify(site, chat.cdp, on.profile);
    } finally {
      if(tab) chat.cdp.close(); /* the tab stays open; a fresh one is the pool's */
    }
  }

  /* moves `site` to a profile whose login has quota (doc/PLANNER.md, "Rotating logins") */
  async rotate(site, bridge) {
    const profiles = bridge.browsers.map(b => b.profile);
    if(profiles.length < 2) return;
    for(let n = 0; n < profiles.length; n++) {
      const at = bridge.browser(site).profile;
      const next = pick(profiles, at, p => this.until(site, p));
      if(next == at) return;
      await this.move(site, next, bridge);
    }
  }

  /* the profile the login `id` of `site` was last seen in */
  profileOf(site, id) {
    const map = this.state[site]?.profiles ?? {};
    return Object.keys(map).find(p => map[p] == id) ?? null;
  }

  /* moves `site` to the profile of the login `id`, for a named chat it made. null when that needs nothing or
     cannot be done, else the refusal to answer with: the login is used up */
  async follow(site, id, bridge) {
    const at = this.rotating && id && this.profileOf(site, id);
    if(!at) return null;
    const b = blockOf(this.state, site, id, this.clock());
    if(b) return Object.assign(new SiteRefusal('rate_limit', b.message, (b.until - this.clock()) / 1000), { login: id, reset_at: Math.floor(b.until / 1000) });
    if(at != bridge.browser(site).profile) await this.move(site, at, bridge);
    return null;
  }

  /* puts `site` into the profile `next` and reads who is signed in there */
  async move(site, next, bridge) {
    await bridge.retire(site);
    of(this.state, site).profile = next;
    this.stats.save();
    bridge.uncool(site);
    log('route', 'profile', { site, profile: next });
    const id = await this.probe(site, bridge, true).catch(e => (log('error', 'profile_probe', { site, message: e.message }), null));
    if(!id) this.out.set(`${site} ${next}`, this.clock() + 600000);
    else {
      const blocked = blockOf(this.state, site, id, this.clock());
      if(blocked) bridge.cool(site, blocked, id);
    }
  }

  /* the entries of GET /v1/limits, who is signed in read first */
  async report(bridge, limiter, sites) {
    for(const [name] of sites) await this.recheck(name, bridge, true);
    return limiter.list(sites).map(e => ({ ...e, login: this.current(e.site), logins: list(this.state, e.site, this.clock()) }));
  }

  /* brings the cooldown of `site` up to who is signed in now; `always`: also with nothing to lift or to add */
  async recheck(site, bridge, always = false) {
    if(!this.sites[site]?.login && !this.rotating) return;
    const blocked = list(this.state, site, this.clock()).some(l => l.limited);
    if(!always && !blocked && !bridge.cooldown.has(site)) return;
    const id = await this.probe(site, bridge).catch(() => null);
    const c = bridge.cooling(site);
    const verdict = judge(this.state, site, id, c && { kind: c.err.kind, login: c.err.login }, this.clock());
    if(verdict?.drop) bridge.uncool(site);
    else if(verdict?.block) bridge.cool(site, verdict.block, id);
  }
}
