/** the requests the bridge is answering and the last ones it answered, for the inspector (doc/INSPECT.md) */
const KEEP = 50;

export class Clients {
  #ids = 0;
  active = new Map(); /* id -> record */
  recent = []; /* newest first */

  constructor(clock = Date.now, skip = /^((\/v1)?\/(inspect(\/chats)?|\/cdp-stream|ui)|\/favicon\.ico)$/) {
    this.clock = clock;
    this.skip = skip;
  }

  /* notes the request; returns end(status), which only counts once, and end.streaming() */
  begin(req, peer = null) {
    const { pathname } = new URL(req.url);
    if(this.skip.test(pathname)) return Object.assign(() => {}, { streaming() {} });
    const id = ++this.#ids,
      h = req.headers;
    const rec = { id, method: req.method, path: pathname, peer: peer ? `${peer.address}:${peer.port}` : null, agent: h.get('user-agent'), session: h.get('x-session-name') ?? h.get('x-session-id'), started: this.clock(), status: null, streaming: false };
    this.active.set(id, rec);
    const end = status => {
      const r = this.active.get(id);
      if(!r) return;
      this.active.delete(id);
      this.recent.unshift({ ...r, status: status ?? r.status, streaming: false, ms: this.clock() - r.started });
      this.recent.length = Math.min(this.recent.length, KEEP);
    };
    return Object.assign(end, { streaming: () => (rec.streaming = true) });
  }

  /* wraps a fetch handler. A streaming reply stays listed until req.ended() */
  track(handler, peerOf = () => null) {
    return async req => {
      const end = this.begin(req, peerOf(req));
      let res;
      req.ended = () => end(res?.status ?? 200);
      try {
        res = await handler(req);
      } catch(e) {
        end(500);
        throw e;
      }
      if(/event-stream/.test(res.headers.get('content-type') ?? '')) {
        end.streaming();
      } else end(res.status);
      return res;
    };
  }

  list() {
    const now = this.clock();
    return { active: [...this.active.values()].map(r => ({ ...r, ms: now - r.started })), recent: this.recent };
  }
}
