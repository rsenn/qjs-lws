import { WebSocketStream } from '../../lib/websocketstream.js';
import { TextDecoder } from 'textcode';

export class CDP {
  #id = 0;
  #pending = new Map();
  #writer;

  async open(wsUrl) {
    const { readable, writable } = await new WebSocketStream(wsUrl).opened;
    this.#writer = writable.getWriter();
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
      if(!p) continue;
      this.#pending.delete(msg.id);
      if(msg.error) p.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
      else p.resolve(msg.result);
    }
    for(const p of this.#pending.values()) p.reject(unreachable('the connection dropped'));
    this.closed = true;
  }

  close() {
    this.#writer?.close().catch(() => {});
  }

  send(method, params = {}) {
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      if(this.closed) return reject(unreachable('the connection is closed'));
      this.#pending.set(id, { resolve, reject });
      Promise.resolve(this.#writer.write(JSON.stringify({ id, method, params }))).catch(e => {
        this.#pending.delete(id);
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
