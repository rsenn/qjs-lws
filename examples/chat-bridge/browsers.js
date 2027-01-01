/* one browser the bridge drives: the bridge's own one for a profile, or (attach) whatever answers on host:port.
   A bridge can have several, one per extra login (doc/PLANNER.md, "Rotating logins"). */
import { fetch } from '../../lib/fetch.js';
import { ownBrowser, profilePid } from './browser.js';
import { CDP } from './cdp.js';
import { BridgeError, unreachable, failure, json } from './errors.js';

/* whether the browser behind the websocket `url` is process `pid` */
async function isPid(url, pid) {
  const cdp = new CDP();
  try {
    await cdp.open(url);
    const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
    return processInfo.some(p => p.type == 'browser' && p.id == pid);
  } catch(e) {
    return false;
  } finally {
    cdp.close();
  }
}

export class Browser {
  #finding = null;
  #socket = null;

  /* `port` of an own browser is where the search for a free one starts; onFound(at) is told each find */
  constructor({ host, port, profile, attach = false, onFound }) {
    Object.assign(this, { host, port, profile, attach, onFound, first: port, own: null });
  }

  /* the browser a tab record belongs to */
  key() {
    return `${this.host}:${this.port}`;
  }

  url(path) {
    return `http://${this.host}:${this.port}${path}`;
  }

  /* chrome builds the ws urls from the Host: header, which may lack the port or be mangled (an IPv6 address):
     use the address the browser was reached at */
  ws(u) {
    return u.replace(/^ws:\/\/[^\/]+/, `ws://${this.host}:${this.port}`);
  }

  /* points host and port at the own browser, found or started. Asked before every use: once that process is gone,
     another browser may answer on its port */
  async use(headless) {
    if(this.attach || this.#running()) return;
    this.#finding ??= ownBrowser({ profile: this.profile, first: this.first, isPid, headless })
      .then(
        at => {
          this.own = at;
          Object.assign(this, { host: at.host, port: at.port });
          this.onFound?.(at);
          console.log(`chat-bridge: ${at.launched ? 'started' : 'using'} ${at.version} on ${at.host}:${at.port}, profile ${at.profile}`);
        },
        e => {
          throw new BridgeError('no_browser', e.message);
        },
      )
      .finally(() => (this.#finding = null));
    await this.#finding;
  }

  #running() {
    return !!this.own && profilePid(this.own.profile) == this.own.pid;
  }

  /* status() after looking for an own browser that already runs, e.g. one a restarted bridge has not used yet.
     Starts none */
  async find() {
    if(!this.attach && !this.#running() && profilePid(this.profile)) await this.use().catch(() => {});
    return this.status();
  }

  /* starts the own browser ahead of its first use (doc/USAGE.md, "Starting it ahead"): where it is. headless
     undefined takes either mode */
  async start(headless) {
    if(this.attach) throw new BridgeError('browser_conflict', 'the bridge attaches to a browser, it starts none');
    const ran = this.#running();
    await this.use(headless);
    const { host, port, pid, version, profile, launched } = this.own;
    if(headless !== undefined && this.own.headless != headless) throw new BridgeError('browser_conflict', `the browser already runs ${this.own.headless ? 'headless' : 'with a window'} (pid ${pid}), close it first`);
    return { object: 'browser', cdp: `${host}:${port}`, host, port, pid, version, profile, headless: this.own.headless, launched: launched && !ran };
  }

  /* the browser in use, for /health and /providers; null before the first use of an own one */
  status() {
    if(this.attach) return { host: this.host, port: this.port, attached: true };
    if(!this.own) return null;
    const { host, port, pid, version, profile, headless, launched } = this.own;
    return { host, port, pid, version, profile, headless, launched, running: profilePid(profile) == pid };
  }

  async json(path) {
    await this.use();
    try {
      return await (await fetch(this.url(path))).json();
    } catch(e) {
      throw unreachable(`${this.host}:${this.port}: ${e.message}`);
    }
  }

  /* the page targets, each knowing its browser and with a ws url that works */
  async tabs() {
    return (await this.json('/json')).filter(t => t.type == 'page').map(t => ({ ...t, browser: this, webSocketDebuggerUrl: t.webSocketDebuggerUrl && this.ws(t.webSocketDebuggerUrl) }));
  }

  /* the browser's own CDP connection, opened once */
  async socket() {
    if(!this.#socket || this.#socket.closed) {
      const v = await this.json('/json/version');
      const cdp = new CDP();
      await cdp.open(this.ws(v.webSocketDebuggerUrl));
      this.#socket = cdp;
    }
    return this.#socket;
  }

  close() {
    this.#socket?.close();
  }
}

/* POST /v1/browser */
export async function browserRoute(browser, req) {
  const answer = e => {
    const f = failure(e);
    return json(f.body, f.status);
  };
  if(req.headers.get('origin')) return json({ error: { message: 'forbidden' } }, 403);
  try {
    const text = await req.text();
    let headless;
    try {
      headless = text.trim() ? JSON.parse(text).headless : undefined;
    } catch(e) {
      return answer(new BridgeError('invalid_request', `the body is not JSON: ${e.message}`));
    }
    if(headless !== undefined && typeof headless != 'boolean') return answer(new BridgeError('invalid_request', 'headless must be true or false'));
    return json(await browser.start(headless));
  } catch(e) {
    return answer(e);
  }
}
