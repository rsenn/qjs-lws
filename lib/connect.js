/**
 * `Bun.connect()`-compatible client sockets (TCP and UNIX), built on lws's
 * raw role. See doc/js/bun.md ("connect(options)") for the decisions.
 */
import createContext, { ContextRefCounter } from './lws/context.js';
import { raw } from './lws/protocols.js';
import { CONNECTING, OPEN, CLOSED, safeClose } from './lws/util.js';

/* what lws puts on the wire in one send, 4 KiB without it: write() has to
   reach the kernel before an exit can drop the rest */
export const RAW_TX_SIZE = 65536;

export class Socket {
  #wsi;
  #handlers;
  #unix;
  #ending = false;
  #bytesRead = 0;
  #bytesWritten = 0;

  constructor(handlers, data, unix) {
    this.#handlers = handlers;
    this.#unix = unix;
    this.data = data;
    this.readyState = CONNECTING;
  }

  get remoteAddress() {
    const peer = this.#wsi?.peer;

    return this.#unix ? this.#unix : peer?.host;
  }
  get remotePort() {
    return this.#unix ? undefined : this.#wsi?.peer?.port;
  }
  get localPort() {
    return this.#unix ? undefined : this.#wsi?.local?.port;
  }
  get localAddress() {
    return this.#unix ? undefined : this.#wsi?.local?.host;
  }

  /** Node's `socket.bytesRead`: bytes delivered to the `data` handler. */
  get bytesRead() {
    return this.#bytesRead;
  }
  /** Node's `socket.bytesWritten`: bytes accepted by write(). */
  get bytesWritten() {
    return this.#bytesWritten;
  }
  /** Node's `socket.writableLength`: bytes lws still has queued. */
  get writableLength() {
    return this.readyState === OPEN ? (this.#wsi?.bufferedAmount ?? 0) : 0;
  }

  /** Bytes accepted (utf-8 length for a string): lws queues what the kernel does not take. */
  write(data) {
    if(this.readyState !== OPEN) return -1;

    /* wsi.write() takes a string or an ArrayBuffer, and returns the byte count */
    const buf = ArrayBuffer.isView(data) ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data;
    const wsi = this.#wsi;
    const n = wsi.write(buf);

    /* no return value: lws reads a non-zero result as "close the connection" */
    if(wsi.sendPipeChoked && this.#handlers.drain)
      wsi.wantWrite(() => {
        if(this.readyState === OPEN) this.#handlers.drain(this);
      });

    if(n > 0) this.#bytesWritten += n;

    return n;
  }

  /** Everything is written straight to lws: nothing to flush. */
  flush() {}

  /** Graceful: closes once lws has written everything queued by write(). */
  end() {
    const wsi = this.#wsi;

    if(this.readyState !== OPEN || this.#ending) return;
    this.#ending = true;
    wsi.wantWrite(() => this.readyState === OPEN && safeClose(wsi));
  }

  /** @private: counts a received chunk */
  _received(n) {
    this.#bytesRead += n;
  }

  /** @private */
  _attach(wsi) {
    this.#wsi = wsi;
  }
}

let ctx;
let current;
const sockets = new Map();

const ref = new ContextRefCounter(() => {
  /* forget the context before destroying it, like lib/tcpsocket.js */
  const c = ctx;

  ctx = undefined;
  c?.destroy();
});

/* a connection whose wsi lws did not tell us about yet: lws runs the
   callbacks of a UNIX connect inside clientConnect(), before it returns */
const lookup = wsi => {
  let entry = sockets.get(wsi);

  if(!entry && current && !current.wsi && wsi.client) {
    entry = current;
    entry.wsi = wsi;
    entry.socket._attach(wsi);
    sockets.set(wsi, entry);
  }

  return entry;
};

const finish = (wsi, entry) => {
  sockets.delete(wsi);
  ref.release(entry);
};

const protocol = {
  name: 'raw',
  txPacketSize: RAW_TX_SIZE,
  ...raw({
    open: wsi => {
      const entry = lookup(wsi);

      if(!entry) return;
      entry.socket.readyState = OPEN;
      entry.handlers.open?.(entry.socket);
      entry.resolve(entry.socket);
    },
    /* no return value: lws reads a non-zero result as "close the connection" */
    message: (wsi, data) => {
      const entry = lookup(wsi);

      if(entry && data !== undefined) {
        const chunk = new Uint8Array(data);

        entry.socket._received(chunk.length);
        entry.handlers.data?.(entry.socket, chunk);
      }
    },
    close: wsi => {
      const entry = lookup(wsi);

      if(!entry) return;

      const { socket } = entry;
      const wasOpen = socket.readyState === OPEN;

      socket.readyState = CLOSED;
      finish(wsi, entry);
      if(wasOpen) entry.handlers.close?.(socket);
    },
    error: (wsi, message) => {
      const entry = lookup(wsi);

      if(!entry) return;
      fail(entry, new Error(message));
      finish(wsi, entry);
    },
  }),
};

function fail(entry, err) {
  const { socket, handlers } = entry;
  const connecting = socket.readyState === CONNECTING;

  socket.readyState = CLOSED;
  if(connecting) {
    (handlers.connectError ?? handlers.error)?.(socket, err);
    entry.reject(err);
  } else handlers.error?.(socket, err);
}

/**
 * `Bun.connect()`: https://bun.com/docs/runtime/networking/tcp
 *
 * @param  {object}   options
 * @param  {string}   [options.hostname]  TCP host
 * @param  {number}   [options.port]      TCP port
 * @param  {string}   [options.unix]      UNIX socket path (instead of hostname/port)
 * @param  {object}   options.socket      `{ open, data, close, error, connectError, drain }`
 * @param  {*}        [options.data]      becomes `socket.data`
 * @return {Promise<Socket>}              resolves after `open`
 */
export function connect({ hostname, port, unix, socket: handlers = {}, data } = {}) {
  return new Promise((resolve, reject) => {
    if(unix === undefined && (hostname === undefined || port === undefined))
      throw new TypeError('connect(): expected { hostname, port } or { unix }');

    const socket = new Socket(handlers, data, unix);
    const entry = { socket, handlers, resolve, reject, wsi: undefined };

    ctx ??= createContext({ listenAcceptRole: 'raw-skt', listenAcceptProtocol: 'raw', protocols: [protocol] });

    ref.add(entry);
    current = entry;

    let wsi;

    try {
      wsi = ctx.clientConnect({ address: unix !== undefined ? '+' + unix : hostname, port: unix !== undefined ? 0 : port, method: 'RAW', protocol: 'raw' });
    } catch(e) {
      /* lws failed the connect at once (e.g. missing UNIX path): no callback comes */
      current = undefined;
      if(entry.wsi) sockets.delete(entry.wsi);
      ref.release(entry);
      fail(entry, e);
      return;
    }
    current = undefined;

    if(!entry.wsi) {
      entry.wsi = wsi;
      socket._attach(wsi);
      sockets.set(wsi, entry);
    }
  });
}

export default connect;
