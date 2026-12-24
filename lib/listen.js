/**
 * `Bun.listen()`-compatible TCP and UNIX listeners, built on lws's raw role.
 * See doc/js/bun.md ("listen(options)") for the decisions.
 */
import createContext from './lws/context.js';
import { raw } from './lws/protocols.js';
import { OPEN, CLOSED } from './lws/util.js';
import { Socket, RAW_TX_SIZE } from './connect.js';
import { LWS_SERVER_OPTION_ONLY_RAW, LWS_SERVER_OPTION_FALLBACK_TO_APPLY_LISTEN_ACCEPT_CONFIG, LWS_SERVER_OPTION_UNIX_SOCK, CONTEXT_PORT_NO_LISTEN, LWSVhost } from 'lws.so';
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
 * @return {{ stop: Function, reload: Function, hostname, port, unix, ref: Function, unref: Function }}
 */
export function listen({ hostname, port, unix, socket: handlers = {}, data } = {}) {
  if(unix === undefined && port === undefined) throw new TypeError('listen(): expected { hostname, port } or { unix }');

  const sockets = new Map();
  let current = handlers;

  /* a stale socket file from a previous run would make the bind fail */
  if(unix !== undefined && stat(unix)?.[1] === 0) remove(unix);

  /* a vhost of its own, only a vhost tells which port it got for port 0 */
  const ctx = createContext({ port: CONTEXT_PORT_NO_LISTEN });
  /* lws takes iface for an interface name or an address, not a host name */
  const iface = hostname === 'localhost' ? '127.0.0.1' : hostname;
  const options = {
    ...(unix !== undefined
      ? { port: 0, iface: unix, options: LWS_SERVER_OPTION_UNIX_SOCK | LWS_SERVER_OPTION_ONLY_RAW }
      : { port, ...(iface ? { iface } : {}), options: LWS_SERVER_OPTION_ONLY_RAW | LWS_SERVER_OPTION_FALLBACK_TO_APPLY_LISTEN_ACCEPT_CONFIG }),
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
            socket.readyState = OPEN;
            sockets.set(wsi, socket);
            current.open?.(socket);
          },
          /* no return value: lws reads a non-zero result as "close the connection" */
          message: (wsi, d) => {
            const socket = sockets.get(wsi);

            if(socket && d !== undefined) {
              const chunk = new Uint8Array(d);

              socket._received(chunk.length);
              current.data?.(socket, chunk);
            }
          },
          close: wsi => {
            const socket = sockets.get(wsi);

            if(!socket) return;
            sockets.delete(wsi);
            socket.readyState = CLOSED;
            socket._closed();
            current.close?.(socket);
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

  let stopped = false;

  return {
    hostname: unix === undefined ? hostname : undefined,
    port: unix === undefined ? vhost.listenPort : undefined,
    unix,
    reload({ socket } = {}) {
      if(!socket) throw new TypeError('reload(): expected { socket }');

      current = socket;
      for(const s of sockets.values()) s._reload(socket);
    },
    /* destroying a context from inside one of its own callbacks is unsafe: defer */
    stop() {
      if(stopped) return;
      stopped = true;
      Promise.resolve().then(() => {
        ctx.destroy();
        if(unix !== undefined) {
          try {
            remove(unix);
          } catch(e) {}
        }
      });
    },
    ref() {},
    unref() {},
  };
}

export default listen;
