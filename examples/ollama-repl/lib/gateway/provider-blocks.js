/**
 * provider-blocks: the harness side of gateway proposal 3.7 (D5). The gateway lists a model usable while every
 * provider that serves it is `rate_limited` in `/providers`; such a model is blocked here until the provider's
 * `resume_at`. See doc/ARCHITECTURE.md, availability, "Provider blocks".
 */

/**
 * @param {Map<string, {blocked: boolean, status: string, until: number|null, approx: boolean, kinds: string[], blocks: object[], platforms?: string[]}>} byModel  availability entries, changed in place
 * @param {{platform: string, status: string, resume_at?: string|null, last_error?: string}[]} providers  `/providers`
 * @param {number} [now]
 * @returns {number} how many models were blocked
 */
export function applyProviderBlocks(byModel, providers, now = Date.now()) {
  const limited = new Map();
  const listed = new Set();

  for(const p of Array.isArray(providers) ? providers : []) {
    listed.add(p.platform);
    const end = p.resume_at ? Date.parse(p.resume_at) : null;
    if(p.status === 'rate_limited' && (end == null || Number.isNaN(end) || end > now)) limited.set(p.platform, { until: Number.isNaN(end) ? null : end, error: p.last_error ?? '' });
  }

  if(!limited.size) return 0;

  let n = 0;

  for(const [, e] of byModel) {
    const platforms = e.platforms ?? [];
    if(e.blocked || !platforms.length || !platforms.every(p => limited.has(p))) continue;

    const ends = platforms.map(p => limited.get(p).until).filter(u => u != null);
    const until = ends.length ? Math.min(...ends) : null;

    e.blocked = true;
    e.status = 'exhausted';
    e.until = until;
    e.approx = false;
    if(!e.kinds.includes('provider')) e.kinds.push('provider');
    e.blocks.push({ kind: 'provider', until, detail: `provider rate limited: ${platforms.map(p => p + (limited.get(p).error ? ` (${limited.get(p).error.slice(0, 60)})` : '')).join(', ')}` });
    n++;
  }

  return n;
}
