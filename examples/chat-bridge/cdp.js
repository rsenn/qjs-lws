/**
 * cdp: one DevTools protocol connection over a WebSocket.
 */
import { WebSocketStream } from '../../lib/websocketstream.js';
import { unreachable } from './errors.js';
import { TextDecoder } from 'textcode';
import { block, log, verbose } from './log.js';

/* observers for real-time CDP command streaming (doc/INSPECT.md) */
const cdpObservers = new Set();

export function observeCDP(fn) {
  cdpObservers.add(fn);
  return () => cdpObservers.delete(fn);
}

function notifyCDP(event, fields, payload) {
  const line = { time: new Date().toISOString(), event, fields, payload };
  for(const fn of cdpObservers) fn(line);
}

export class CDP {
  static #open = new Set();
  #id = 0;
  #pending = new Map();
  #writer;
  #target;

  /* `cdp` events need --verbose: params hold the prompt, and reply polling would flood the log */
  #log(event, fields, payload) {
    if(verbose()) log('cdp', event, { target: this.#target, ...fields }, payload);
    notifyCDP(event, { target: this.#target, ...fields }, payload);
  }

  async open(wsUrl) {
    this.#target = wsUrl.split('/').pop(); /* the target id of a tab */
    const { readable, writable } = await new WebSocketStream(wsUrl).opened;
    this.#writer = writable.getWriter();
    this.opened = Date.now();
    CDP.#open.add(this);
    this.#read(readable);
  }

  async #read(readable) {
    const reader = readable.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for(;;) {
      const { done, value } = await reader.read();
      if(done) break;
      buf += typeof value == 'string' ? value : dec.decode(value, { stream: true });
      try {
        var msg = JSON.parse(buf);
      } catch(e) {
        continue; /* incomplete frame, keep buffering */
      }
      buf = '';
      const p = this.#pending.get(msg.id);
      if(!p) {
        if(msg.id === undefined && msg.method && verbose()) this.#log(`event < ${msg.method}`, {}, block(JSON.stringify(msg.params ?? {}), '| '));
        continue;
      }
      this.#log(`#${msg.id} < ${msg.error ? 'err' : 'ok'}`, { code: msg.error?.code }, verbose() ? block(JSON.stringify(msg.error ?? msg.result ?? {}), '| ') : []);
      this.#pending.delete(msg.id);
      if(msg.error) p.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
      else p.resolve(msg.result);
    }
    const pending = this.#pending.size;
    for(const p of this.#pending.values()) p.reject(unreachable('the connection dropped'));
    if(pending) this.#log('drop', { pending });
    this.closed = true;
    CDP.#open.delete(this);
  }

  /* the open connections, for the inspector (doc/INSPECT.md) */
  static list() {
    return [...CDP.#open].map(c => ({ target: c.#target, age: Date.now() - c.opened, sent: c.#id, pending: c.#pending.size }));
  }

  close() {
    this.#log('close');
    this.#writer?.close().catch(() => {});
  }

  send(method, params = {}) {
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      if(this.closed) return reject(unreachable('the connection is closed'));
      this.#pending.set(id, { resolve, reject });
      if(verbose()) this.#log(`#${id} > ${method}`, {}, Object.keys(params).length ? block(JSON.stringify(params), '| ') : []);
      Promise.resolve(this.#writer.write(JSON.stringify({ id, method, params }))).catch(e => {
        this.#pending.delete(id);
        this.#log(`#${id} < unsent`);
        reject(unreachable(e.message));
      });
    });
  }

  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if(r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
}
