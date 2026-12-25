/**
 * `Bun.listen()`-compatible TCP and UNIX listeners, built on lws's raw role.
 * See doc/js/bun.md ("listen(options)") for the decisions.
 */
import createContext from './lws/context.js';
import { raw } from './lws/protocols.js';
import { tlsContextOptions } from './lws/tls.js';
import { CONNECTING, OPEN, CLOSED } from './lws/util.js';
import { Socket, RAW_TX_SIZE } from './connect.js';
import { LWS_SERVER_OPTION_ONLY_RAW, LWS_SERVER_OPTION_FALLBACK_TO_APPLY_LISTEN_ACCEPT_CONFIG, LWS_SERVER_OPTION_UNIX_SOCK, LWS_SERVER_OPTION_ALLOW_NON_SSL_ON_SSL_PORT, LWS_SERVER_OPTION_DO_SSL_GLOBAL_INIT, LWS_SERVER_OPTION_REDIRECT_HTTP_TO_HTTPS, CONTEXT_PORT_NO_LISTEN, LWSVhost } from 'lws.so';
import { remove, stat } from 'os';

/**
 * `Bun.listen()`: https://bun.com/docs/runtime/networking/tcp
 *
 * @param  {object}  options
 * @param  {string}  [options.hostname]  address to bind (default all)
 * @param  {number}  [options.port]
 * @param  {string}  [options.unix]      UNIX socket path (instead of hostname/port)
 * @param  {object}  options.socket      `{ open, data, close, error, drain, timeout }`
 * @param  {*}       [options.data]      becomes `socket.data` of every accepted socket
 * @param  {true|object} [options.tls]   as serve()'s, see lib/lws/tls.js
 * @return {{ stop: Function, reload: Function, hostname, port, unix, ref: Function, unref: Function }}
 */
export function listen({ hostname, port, unix, socket: handlers = {}, data, tls } = {}) {
  if(unix === undefined && port === undefined) throw new TypeError('listen(): expected { hostname, port } or { unix }');

  const sockets = new Map();
  let current = handlers;

  /* a stale socket file from a previous run would make the bind fail */
  if(unix !== undefined && stat(unix)?.[1] === 0) remove(unix);

  const opened = socket => {
    if(socket.readyState !== CONNECTING) return;
    socket.readyState = OPEN;
    current.open?.(socket);
  };

  /* before the context: it throws for a bad tls, which would leak it */
  const { options: tlsOptions = 0, ...tlsFields } = tlsContextOptions(tls);
  /* a vhost of its own, only a vhost tells which port it got for port 0 */
  const ctx = createContext({ port: CONTEXT_PORT_NO_LISTEN });
  /* lws takes iface for an interface name or an address, not a host name */
  const iface = hostname === 'localhost' ? '127.0.0.1' : hostname;
  /* a raw listener takes no plaintext on a TLS port, whatever rejectUnauthorized says.
     Both masked options contain the global init bit, which TLS needs */
  const sslOptions = tls ? (tlsOptions & ~(LWS_SERVER_OPTION_ALLOW_NON_SSL_ON_SSL_PORT | LWS_SERVER_OPTION_REDIRECT_HTTP_TO_HTTPS)) | LWS_SERVER_OPTION_DO_SSL_GLOBAL_INIT : 0;
  const options = {
    ...tlsFields,
    ...(unix !== undefined
      ? { port: 0, iface: unix, options: LWS_SERVER_OPTION_UNIX_SOCK | LWS_SERVER_OPTION_ONLY_RAW | sslOptions }
      : { port, ...(iface ? { iface } : {}), options: LWS_SERVER_OPTION_ONLY_RAW | LWS_SERVER_OPTION_FALLBACK_TO_APPLY_LISTEN_ACCEPT_CONFIG | sslOptions }),
    vhostName: 'listen',
    listenAcceptRole: 'raw-skt',
    listenAcceptProtocol: 'raw',
    protocols: [
      {
        name: 'raw',
        txPacketSize: RAW_TX_SIZE,
        ...raw({
          open: wsi => {
            const socket = new Socket(current, data);

            socket._attach(wsi);
            sockets.set(wsi, socket);
            /* with tls lws reports the connection before the handshake: it is
               open once it turns writable or delivers data */
            if(tls) wsi.wantWrite(() => opened(socket));
            else opened(socket);
          },
          /* no return value: lws reads a non-zero result as "close the connection" */
          message: (wsi, d) => {
            const socket = sockets.get(wsi);

            if(socket && d !== undefined) {
              const chunk = new Uint8Array(d);

              opened(socket);
              socket._received(chunk.length);
              current.data?.(socket, chunk);
            }
          },
          close: wsi => {
            const socket = sockets.get(wsi);

            if(!socket) return;

            const wasOpen = socket.readyState !== CONNECTING;

            sockets.delete(wsi);
            socket.readyState = CLOSED;
            socket._closed();
            if(wasOpen) current.close?.(socket);
            if(stopped) release();
          },
          error: (wsi, message) => {
            const socket = sockets.get(wsi);

            if(socket) current.error?.(socket, new Error(message));
          },
        }),
      },
    ],
  };
  let vhost;

  try {
    vhost = new LWSVhost(ctx, options);
  } catch(e) {
    ctx.destroy();
    throw e;
  }

  let stopped = false,
    closeActive = false,
    destroyed = false;

  /* destroying a context from inside one of its own callbacks is unsafe: defer */
  const release = () =>
    Promise.resolve().then(() => {
      if(destroyed || (sockets.size && !closeActive)) return;
      destroyed = true;
      ctx.destroy();
    });

  return {
    hostname: unix === undefined ? hostname : undefined,
    port: unix === undefined ? vhost.listenPort : undefined,
    unix,
    reload({ socket } = {}) {
      if(!socket) throw new TypeError('reload(): expected { socket }');

      current = socket;
      for(const s of sockets.values()) s._reload(socket);
    },
    /* Bun's stop(): the listener closes, open connections stay unless
       closeActiveConnections is set */
    stop(closeActiveConnections = false) {
      closeActive ||= !!closeActiveConnections;

      if(!stopped) {
        stopped = true;
        Promise.resolve().then(() => {
          if(!destroyed) vhost.closeListen();
          if(unix !== undefined) {
            try {
              remove(unix);
            } catch(e) {}
          }
          release();
        });
      } else {
        release();
      }
    },
    ref() {},
    unref() {},
  };
}

export default listen;
