/* limits of a site, learned from real sends, and the notices that teach them (doc/PLANNER.md, "Limits",
   "Errors"). No imports; times are unix seconds */

export const START = { max_chars: 12000, gap_s: 10 };

const WEEK = 7 * 86400;

const TOO_FAST_RE = /(sending|sent)[\w\s]{0,30}too (quickly|fast)|too many requests too quickly|please slow down/i;
const TOO_LONG_RE = /(message|prompt|input|text) (is )?too long|(nachricht|eingabe) ist zu lang/i;
const SWITCHED_RE = /switched to (a |an )?(smaller|different|other|another|less)[\w\s-]{0,20}model|now using a different model/i;

/* page-side: whether a human check is in front of the page */
export const CHALLENGE = `(() => !![...document.querySelectorAll('iframe[src*="challenges.cloudflare.com"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], #challenge')].find(e => e.offsetParent !== null || e.offsetWidth)
  || /verify (that )?you(\\s+a|')re human|are you a robot/i.test(document.body?.innerText.slice(0, 2000) ?? ''))()`;

/* page-side: the line saying the account is suspended, '' without one */
export const SUSPENDED = `((document.body?.innerText ?? '').split('\\n').find(l => /account[^.]{0,40}(suspended|banned|disabled|deactivated)|(suspended|banned) until|konto[^.]{0,40}gesperrt/i.test(l)) ?? '').trim().slice(0, 300)`;

/* new page lines -> { kind: 'too_fast'|'too_long', line } or null */
export function notice(text) {
  for(const line of String(text).split('\n')) {
    if(TOO_FAST_RE.test(line)) return { kind: 'too_fast', line };
    if(TOO_LONG_RE.test(line)) return { kind: 'too_long', line };
  }
  return null;
}

/* whether the lines that are new since the send, and not the prompt's or the reply's own, name a model switch */
export function switched(before, after, ...own) {
  const squash = t => String(t).replace(/\s+/g, ''),
    mine = squash(own.join(''));
  const seen = new Set(before);
  return after.some(l => SWITCHED_RE.test(l) && !seen.has(l) && !mine.includes(squash(l)));
}

/* what of a completion was not as asked: { extra (for chat_bridge), flags (for the watched turn), warning } */
export function noticed({ prompt, shown, pick, switched }) {
  const extra = {},
    flags = [],
    warnings = [];
  if(switched) {
    extra.model = { before: pick ?? null, after: null };
    flags.push('model_switched');
    warnings.push('the site switched the model');
  }
  const squash = t => String(t ?? '').replace(/\s+/g, '');
  const p = squash(prompt),
    s = squash(shown);
  if(s && p.length - s.length > 20 && p.startsWith(s)) {
    extra.sent = { chars: prompt.length, read_chars: shown.length, truncated: true };
    flags.push('truncated');
    warnings.push(`the site cut the message to ${shown.length} of ${prompt.length} characters`);
  }
  return { extra, flags, warning: warnings.join('; ') || undefined };
}

export const newState = () => ({ max_chars: null, good: 0, gap_s: null, window: null, sends: [], blocked: null, reset_at: null });

/* a learned value nobody ran into for long is relaxed one step */
export function relax(s, now) {
  const m = s.max_chars,
    g = s.gap_s,
    w = s.window;
  if(m && now - m.at >= WEEK) Object.assign(m, { value: Math.floor(m.value * 1.25), at: now });
  if(g && now - g.at >= WEEK) s.gap_s = g.value > 1 ? { value: Math.floor(g.value / 2), at: now } : null;
  if(w?.seconds && now - w.at >= 3 * w.seconds) Object.assign(w, { limit: Math.ceil(w.limit * 1.25), at: now });
  if(s.reset_at && now >= s.reset_at) Object.assign(s, { blocked: null, reset_at: null });
}

/* a prompt of `chars` went through */
export function sent(s, chars, now) {
  const last = s.sends.at(-1);
  relax(s, now);
  if(s.max_chars && chars >= 0.9 * s.max_chars.value) s.max_chars = { value: Math.floor(s.max_chars.value * 1.25), at: now };
  if(s.gap_s && last !== undefined && now - last <= s.gap_s.value + 2) s.gap_s = s.gap_s.value > 1 ? { value: s.gap_s.value - 1, at: now } : null;
  s.good = Math.max(s.good, chars);
  s.sends = [...s.sends.slice(-499), now];
  s.blocked = s.reset_at = null;
}

/* the site refused: `kind` as of the SiteRefusal, `retry` seconds or undefined */
export function refused(s, kind, { chars = 0, now, retry }) {
  relax(s, now);
  if(kind == 'too_long') {
    const good = s.good < chars ? s.good : 0;
    s.max_chars = { value: Math.max(1, Math.floor((chars + good) / 2)), at: now };
    s.good = good;
  } else if(kind == 'too_fast') {
    s.gap_s = { value: 2 * (s.gap_s?.value ?? START.gap_s), at: now };
    s.blocked = 'too_fast';
    s.reset_at = now + (retry ?? s.gap_s.value);
  } else if(kind == 'rate_limit') {
    const seconds = retry ? Math.ceil(retry) : (s.window?.seconds ?? null);
    const count = s.sends.filter(t => !seconds || now - t < seconds).length;
    if(count) s.window = { limit: count, seconds, at: now };
    s.blocked = 'quota';
    s.reset_at = retry ? now + Math.ceil(retry) : null;
  } else if(kind == 'verification') s.blocked = 'verification';
}

/* when the next prompt may be typed, null: now */
export function nextSendAt(s, now) {
  const at = s.gap_s && s.sends.length ? s.sends.at(-1) + s.gap_s.value : 0;
  return at > now ? at : null;
}

/* the longest prompt the bridge types, null: no limit known */
export const maxChars = (s, maxPrompt) => Math.min(maxPrompt ?? Infinity, s.max_chars?.value ?? Infinity) || null;

const finite = v => (Number.isFinite(v) ? v : null);

/* one entry of GET /v1/limits */
export function view(s, site, account, maxPrompt, now) {
  relax(s, now);
  const w = s.window;
  const used = w ? s.sends.filter(t => !w.seconds || now - t < w.seconds).length : null;
  const learned = s.max_chars && s.max_chars.value < (maxPrompt ?? Infinity);
  return {
    site,
    account,
    max_chars: { value: finite(maxChars(s, maxPrompt)) ?? START.max_chars, source: learned ? 'learned' : maxPrompt ? 'site' : s.max_chars ? 'learned' : 'start', learned_at: s.max_chars?.at ?? null },
    gap_s: { value: s.gap_s?.value ?? START.gap_s, source: s.gap_s ? 'learned' : 'start', learned_at: s.gap_s?.at ?? null },
    window: { limit: w?.limit ?? null, seconds: w?.seconds ?? null, used, remaining: w ? Math.max(0, w.limit - used) : null, learned_at: w?.at ?? null },
    next_send_at: nextSendAt(s, now) ?? (s.reset_at && s.reset_at > now ? s.reset_at : null),
    reset_at: s.reset_at,
    blocked: s.blocked,
  };
}

/* the limits of the sites of one bridge, kept in `stats.data.limits` */
export class Limits {
  constructor(stats, { account = 'default', login = () => null, clock = () => Date.now() } = {}) {
    Object.assign(this, { stats, account, login, clock });
  }

  now() {
    return Math.floor(this.clock() / 1000);
  }

  /* the login limits are kept under: the one signed in, else --account */
  key(name) {
    return this.login(name) ?? this.account;
  }

  state(name) {
    return ((this.stats.data.limits ??= {})[`${name} ${this.key(name)}`] ??= newState());
  }

  max(name, maxPrompt) {
    const s = this.state(name);
    relax(s, this.now());
    return maxChars(s, maxPrompt);
  }

  /* seconds until the learned gap lets the next prompt through, 0: now */
  wait(name) {
    const at = nextSendAt(this.state(name), this.now());
    return at ? at - this.now() : 0;
  }

  sent(name, chars) {
    sent(this.state(name), chars, this.now());
    this.stats.save();
  }

  /* learns from a failure; a quota refusal gets its reset_at */
  failed(name, e, chars) {
    if(!e?.kind) return;
    const s = this.state(name);
    refused(s, e.kind, { chars, now: this.now(), retry: e.retry });
    if(e.kind == 'rate_limit' && e.retry) e.reset_at = this.now() + Math.ceil(e.retry);
    if(e.kind == 'too_long') e.max_chars = s.max_chars.value;
    if(e.kind == 'too_fast') e.retry ??= s.gap_s.value;
    this.stats.save();
  }

  list(sites) {
    return sites.map(([name, site]) => view(this.state(name), name, this.key(name), site.maxPrompt, this.now()));
  }
}
