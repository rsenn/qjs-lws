/**
 * `Bun.connect()`-compatible client sockets (TCP and UNIX), built on lws's
 * raw role. See doc/js/bun.md ("connect(options)") for the decisions.
 */
import { setTimeout, clearTimeout } from 'os';
import createContext, { ContextRefCounter } from './lws/context.js';
import { raw } from './lws/protocols.js';
import { tlsClientOptions, tlsConnectFlags } from './lws/tls.js';
import { LWS_SERVER_OPTION_DO_SSL_GLOBAL_INIT, LCCSCF_USE_SSL } from 'lws.so';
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
  #idle = 0;
  #timer;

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
    this.#arm();

    return n;
  }

  /** Everything is written straight to lws: nothing to flush. */
  flush() {}

  /** Graceful: writes `data`, if any, and closes once lws has written everything queued. */
  end(data) {
    const wsi = this.#wsi;

    if(this.readyState !== OPEN || this.#ending) return;
    if(data !== undefined) this.write(data);
    this.#ending = true;
    wsi.wantWrite(() => this.readyState === OPEN && safeClose(wsi));
  }

  /** Bun's `socket.timeout(seconds)`: the `timeout` handler runs after that long without traffic, 0 turns it off. */
  timeout(seconds) {
    this.#idle = seconds * 1000;
    this.#arm();
  }

  /* (re)starts the idle timer */
  #arm() {
    if(this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;

    if(this.#idle > 0 && this.readyState !== CLOSED)
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        if(this.readyState === OPEN) this.#handlers.timeout?.(this);
      }, this.#idle);
  }

  /** @private: counts a received chunk */
  _received(n) {
    this.#bytesRead += n;
    this.#arm();
  }

  /** @private: end() was called */
  get _ending() {
    return this.#ending;
  }

  /** @private: the connection is gone */
  _closed() {
    this.#idle = 0;
    this.#arm();
  }

  /** @private: listener.reload() */
  _reload(handlers) {
    this.#handlers = handlers;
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

/* the entry gives up its context: its own one with tls, else its share of ctx */
const release = entry => {
  const own = entry.ctx;

  entry.ctx = undefined;
  /* later: destroy() runs lws callbacks, and we may be inside one */
  if(own) Promise.resolve().then(() => own.destroy());
  else ref.release(entry);
};

const finish = (wsi, entry) => {
  sockets.delete(wsi);
  release(entry);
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
      socket._closed();
      finish(wsi, entry);
      if(!wasOpen) return;
      /* only when the peer closes: end() of our own is not an end of the input */
      if(!socket._ending) entry.handlers.end?.(socket);
      entry.handlers.close?.(socket);
    },
    error: (wsi, message) => {
      const entry = lookup(wsi);

      if(!entry) return;
      /* lws says 'conn fail: ECONNREFUSED' or 'DNS NXDOMAIN' */
      const code = /^DNS /.test(message) ? 'ENOTFOUND' : /\bE[A-Z]{3,}\b/.exec(message)?.[0];

      fail(entry, Object.assign(new Error(message), code && { code }));
      finish(wsi, entry);
    },
  }),
};

function fail(entry, err) {
  const { socket, handlers } = entry;
  const connecting = socket.readyState === CONNECTING;

  socket.readyState = CLOSED;
  socket._closed();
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
 * @param  {object}   options.socket      `{ open, data, close, error, connectError, drain, timeout }`
 * @param  {*}        [options.data]      becomes `socket.data`
 * @param  {true|object} [options.tls]    `{ ca, cert, key, rejectUnauthorized, serverName }`
 * @return {Promise<Socket>}              resolves after `open`
 */
export function connect({ hostname, port, unix, socket: handlers = {}, data, tls } = {}) {
  return new Promise((resolve, reject) => {
    if(unix === undefined && (hostname === undefined || port === undefined))
      throw new TypeError('connect(): expected { hostname, port } or { unix }');

    const socket = new Socket(handlers, data, unix);
    const entry = { socket, handlers, resolve, reject, wsi: undefined };

    const options = { listenAcceptRole: 'raw-skt', listenAcceptProtocol: 'raw', protocols: [protocol] };
    const info = { address: unix !== undefined ? '+' + unix : hostname, port: unix !== undefined ? 0 : port, method: 'RAW', protocol: 'raw' };

    if(tls) {
      const { serverName } = tls === true ? {} : tls;

      entry.ctx = createContext({ ...options, options: LWS_SERVER_OPTION_DO_SSL_GLOBAL_INIT, ...tlsClientOptions(tls) });
      info.sslConnection = LCCSCF_USE_SSL | tlsConnectFlags(tls);
      info.host = serverName ?? hostname ?? 'localhost';
    } else {
      ctx ??= createContext(options);
      ref.add(entry);
    }

    current = entry;

    let wsi;

    try {
      wsi = (entry.ctx ?? ctx).clientConnect(info);
    } catch(e) {
      /* lws failed the connect at once (e.g. missing UNIX path): no callback comes */
      current = undefined;
      if(entry.wsi) sockets.delete(entry.wsi);
      release(entry);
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
