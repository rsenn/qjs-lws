/**
 * headroom: how much of a platform's month budget is left, and what that means for a model.
 *
 * ```js
 * const shares = platformShares(gateway.state.budget.models);   // Map platform -> share left 0..1
 * modelHeadroom(['kilo', 'openrouter'], shares);                // the best of its platforms, null when none is known
 * ```
 *
 * See doc/ARCHITECTURE.md "Headroom". A platform's rows that have no budget say nothing about it.
 */

const cache = new WeakMap();

/**
 * Share of the month budget left per platform, from the rows of `/api/fallback/token-usage` (`{ platform, used, budget }`).
 * A platform none of whose rows has a budget is left out. Memoised by the rows array.
 *
 * @returns {Map<string, number>}
 */
export function platformShares(rows) {
  if(!Array.isArray(rows)) return new Map();
  if(cache.has(rows)) return cache.get(rows);

  const per = new Map();
  for(const r of rows) {
    if(!(r.budget > 0)) continue;
    const p = per.get(r.platform) ?? per.set(r.platform, { used: 0, budget: 0 }).get(r.platform);
    p.used += r.used ?? 0;
    p.budget += r.budget;
  }

  const shares = new Map([...per].map(([k, p]) => [k, Math.max(0, Math.min(1, 1 - p.used / p.budget))]));
  cache.set(rows, shares);
  return shares;
}

/** the best share left among the platforms that serve a model, null when no platform's is known */
export function modelHeadroom(platforms, shares) {
  let best = null;
  for(const p of platforms ?? []) {
    const v = shares.get(p);
    if(v != null && (best === null || v > best)) best = v;
  }
  return best;
}
