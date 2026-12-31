/**
 * image-quota: gemini's usage meters read from its usage page, what the image jobs cost of them and when they
 * reset. See doc/IMAGES.md, "Quota and reset times".
 */
import { loadFile, open } from 'std';
import { setTimeout } from 'os';
import { imageDir, makeDirs } from './image-store.js';

export const USAGE_PAGE = 'https://gemini.google.com/usage';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WINDOWS = ['current', 'weekly'];
const KEEP = 100; /* reset times and jobs remembered */

/* what the page says of each meter: { current: { used, text }, weekly }, null for one that is not there */
const METERS = `(() => { const one = id => {
    const text = document.querySelector('[data-testid=' + id + ']')?.innerText, used = /(\\d+)\\s*%/.exec(text ?? '')?.[1];
    return used == null ? null : { used: +used, text: text.split('\\n').map(s => s.trim()).find(s => /\\d:\\d\\d/.test(s)) ?? null };
  };
  return { current: one('current-usage'), weekly: one('weekly-usage') }; })()`;

/* "Resets at 8:52 AM" or "Resets Dec 30 at 6:52 PM" -> the next such local time in epoch seconds, else null */
export function parseResetAt(text, now = Date.now()) {
  const at = /(\d{1,2}):(\d\d)\s*([ap])?/i.exec(text ?? '');
  if(!at) return null;
  const hour = at[3] ? (+at[1] % 12) + (at[3].toLowerCase() == 'p' ? 12 : 0) : +at[1];
  const day = new RegExp(`\\b(${MONTHS.join('|')})[a-z]*\\.?\\s+(\\d{1,2})\\b`, 'i').exec(text);
  const t = new Date(now);
  if(day) t.setMonth(MONTHS.indexOf(day[1].toLowerCase()), +day[2]);
  t.setHours(hour, +at[2], 0, 0);
  /* a minute of grace: the page still shows a time that is just passing */
  if(t.getTime() < now - 60000) day ? t.setFullYear(t.getFullYear() + 1) : t.setDate(t.getDate() + 1);
  return Math.floor(t.getTime() / 1000);
}

/* a reading of the meters in a tab `openUsage()` gives on the usage page, null if the page shows none */
export async function readMeters(openUsage, { now = Date.now, tries = 30, wait = 500 } = {}) {
  const tab = await openUsage();
  try {
    let raw = null;
    for(let i = 0; i < tries && !(raw = await tab.chat.cdp.eval(METERS))?.current; i++) await new Promise(r => setTimeout(r, wait));
    if(!raw?.current) return null;
    const t = now(),
      meter = m => m && { used: m.used, reset: m.text, resetAt: parseResetAt(m.text, t) };
    return { at: Math.floor(t / 1000), current: meter(raw.current), weekly: meter(raw.weekly) };
  } finally {
    await tab.close().catch(() => {});
  }
}

const empty = () => ({ reading: null, resets: { current: [], weekly: [] }, jobs: [] });

/* `state` with a newer reading and its reset times */
export function addReading(state, reading) {
  const resets = {};
  for(const w of WINDOWS) {
    const seen = state.resets[w],
      at = reading[w]?.resetAt;
    resets[w] = (at && !seen.includes(at) ? [...seen, at] : seen).slice(-KEEP);
  }
  return { ...state, reading, resets };
}

/* `state` with what a job moved each meter by; null where the window reset in between */
export function addJob(state, kind, before, after) {
  const cost = w => (before[w] && after[w] && before[w].resetAt == after[w].resetAt && after[w].used >= before[w].used ? after[w].used - before[w].used : null);
  return { ...state, jobs: [...state.jobs, { at: after.at, kind, current: cost('current'), weekly: cost('weekly') }].slice(-KEEP) };
}

const median = a => {
  const s = a.toSorted((x, y) => x - y),
    m = s.length >> 1;
  return !s.length ? null : s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export const perImage = state => Object.fromEntries(WINDOWS.map(w => [w, median(state.jobs.map(j => j[w]).filter(v => v != null))]));

/* seconds until the exhausted meter resets: the weekly one if it is full, else the current window's */
export function retryAfter(reading, now = Date.now()) {
  const m = reading?.weekly?.used >= 100 ? reading.weekly : reading?.current;
  const left = m?.resetAt ? m.resetAt - Math.floor(now / 1000) : 0;
  return left > 0 ? left : null;
}

/* what GET /v1/images/quota answers */
export function quotaView(state) {
  const { reading } = state,
    cost = perImage(state);
  const view = m => m && { used: m.used, reset: m.reset, reset_at: m.resetAt ? new Date(m.resetAt * 1000).toISOString() : null };
  const left = WINDOWS.filter(w => cost[w] > 0 && reading?.[w]).map(w => Math.floor((100 - reading[w].used) / cost[w]));
  return {
    object: 'quota',
    read: reading ? new Date(reading.at * 1000).toISOString() : null,
    current: view(reading?.current ?? null),
    weekly: view(reading?.weekly ?? null),
    per_image: cost,
    images_left: left.length ? Math.max(0, Math.min(...left)) : null,
    resets: state.resets
  };
}

/* the meters with their memory in `dir`/quota.json; `openUsage` as for readMeters() */
export function quotaMeter(openUsage, dir = imageDir(), opts = {}) {
  /* opts.key(): the login the reading is of, '' for the only one */
  const path = () => `${dir}/quota${opts.key?.() ? `-${opts.key()}` : ''}.json`;
  const load = () => {
    try {
      return { ...empty(), ...JSON.parse(loadFile(path())) };
    } catch(e) {
      return empty();
    }
  };
  const save = state => {
    makeDirs(dir);
    const f = open(path(), 'w');
    f?.puts(JSON.stringify(state, null, 2) + '\n');
    f?.close();
  };
  return {
    state: load,
    /* reads the page and remembers it, null if it cannot be read */
    async read() {
      const reading = await readMeters(openUsage, opts).catch(() => null);
      if(reading) save(addReading(load(), reading));
      return reading;
    },
    job(kind, before, after) {
      if(before && after) save(addJob(load(), kind, before, after));
    }
  };
}
