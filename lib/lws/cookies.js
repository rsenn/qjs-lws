/**
 * The cookies of fetch() with credentials 'include', rules in doc/js/fetch-cookies.md.
 */
import { URL } from './url.js';

const isIP = host => host.startsWith('[') || /^[0-9.]+$/.test(host);

const domainMatch = (host, domain) => host === domain || (!isIP(host) && host.endsWith('.' + domain));

const pathMatch = (path, prefix) => path === prefix || (path.startsWith(prefix) && (prefix.endsWith('/') || path[prefix.length] === '/'));

/* the directory of the request's path */
const defaultPath = path => path.slice(0, path.lastIndexOf('/')) || '/';

/* { name, value, domain, hostOnly, path, secure, expires } of one Set-Cookie value, or null */
function parse(line, { hostname, pathname, protocol }, now) {
  const [pair, ...attributes] = line.split(';');
  const eq = pair.indexOf('=');

  if(eq < 0 || !pair.slice(0, eq).trim()) return null;

  const cookie = { name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim(), domain: hostname, hostOnly: true, path: defaultPath(pathname), secure: false, expires: Infinity };
  let maxAge;

  for(const attribute of attributes) {
    const i = attribute.indexOf('=');
    const key = (i < 0 ? attribute : attribute.slice(0, i)).trim().toLowerCase();
    const value = i < 0 ? '' : attribute.slice(i + 1).trim();

    if(key === 'secure') cookie.secure = true;
    else if(key === 'path' && value.startsWith('/')) cookie.path = value;
    else if(key === 'max-age' && /^-?\d+$/.test(value)) maxAge = Number(value);
    else if(key === 'expires' && !Number.isNaN(Date.parse(value))) cookie.expires = Date.parse(value);
    else if(key === 'domain' && value) {
      const domain = value.replace(/^\./, '').toLowerCase();

      if(domain !== hostname && (!domain.includes('.') || !domainMatch(hostname, domain))) return null;

      if(domain.includes('.') && !isIP(domain)) {
        cookie.domain = domain;
        cookie.hostOnly = false;
      }
    }
  }

  if(maxAge !== undefined) cookie.expires = maxAge > 0 ? now + maxAge * 1000 : 0;
  if(cookie.secure && protocol !== 'https:') return null;

  return cookie;
}

export class CookieJar {
  #cookies = new Map();

  /** Takes the Set-Cookie values of a response to `url`. */
  store(url, lines, now = Date.now()) {
    const from = new URL(url);

    for(const line of lines) {
      const cookie = parse(line, from, now);

      if(!cookie) continue;

      const key = JSON.stringify([cookie.name, cookie.domain, cookie.path]);

      if(cookie.expires <= now) this.#cookies.delete(key);
      else this.#cookies.set(key, cookie);
    }
  }

  /** The Cookie header for `url`, longer paths first, or undefined. */
  header(url, now = Date.now()) {
    const { hostname, pathname, protocol } = new URL(url);
    const found = [];

    for(const [key, c] of this.#cookies) {
      if(c.expires <= now) this.#cookies.delete(key);
      else if((c.hostOnly ? hostname === c.domain : domainMatch(hostname, c.domain)) && pathMatch(pathname, c.path) && (!c.secure || protocol === 'https:')) found.push(c);
    }

    if(found.length) return found.sort((a, b) => b.path.length - a.path.length).map(c => `${c.name}=${c.value}`).join('; ');
  }
}
