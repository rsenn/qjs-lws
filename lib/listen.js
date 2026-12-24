/**
 * `Bun.listen()`-compatible TCP and UNIX listeners, built on lws's raw role.
 * See doc/js/bun.md ("listen(options)") for the decisions.
 */
import createContext from './lws/context.js';
import { raw } from './lws/protocols.js';
import { OPEN, CLOSED } from './lws/util.js';
import { Socket, RAW_TX_SIZE } from './connect.js';
import { LWS_SERVER_OPTION_ONLY_RAW, LWS_SERVER_OPTION_FALLBACK_TO_APPLY_LISTEN_ACCEPT_CONFIG, LWS_SERVER_OPTION_UNIX_SOCK } from 'lws.so';
import { remove, stat } from 'os';

/**
 * `Bun.listen()`: https://bun.com/docs/runtime/networking/tcp
 *
 * @param  {object}  options
 * @param  {string}  [options.hostname]  address to bind (default all)
 * @param  {number}  [options.port]
 * @param  {string}  [options.unix]      UNIX socket path (instead of hostname/port)
 * @param  {object}  options.socket      `{ open, data, close, error, drain }`
 * @param  {*}       [options.data]      becomes `socket.data` of every accepted socket
 * @return {{ stop: Function, hostname, port, unix, ref: Function, unref: Function }}
 */
export function listen({ hostname, port, unix, socket: handlers = {}, data } = {}) {
  if(unix === undefined && port === undefined) throw new TypeError('listen(): expected { hostname, port } or { unix }');

  const sockets = new Map();

  /* a stale socket file from a previous run would make the bind fail */
  if(unix !== undefined && stat(unix)?.[1] === 0) remove(unix);

  const ctx = createContext({
    ...(unix !== undefined
      ? { port: 0, iface: unix, options: LWS_SERVER_OPTION_UNIX_SOCK | LWS_SERVER_OPTION_ONLY_RAW }
      : { port, ...(hostname ? { iface: hostname } : {}), options: LWS_SERVER_OPTION_ONLY_RAW | LWS_SERVER_OPTION_FALLBACK_TO_APPLY_LISTEN_ACCEPT_CONFIG }),
    listenAcceptRole: 'raw-skt',
    listenAcceptProtocol: 'raw',
    protocols: [
      {
        name: 'raw',
        txPacketSize: RAW_TX_SIZE,
        ...raw({
          open: wsi => {
            const socket = new Socket(handlers, data);

            socket._attach(wsi);
            socket.readyState = OPEN;
            sockets.set(wsi, socket);
            handlers.open?.(socket);
          },
          /* no return value: lws reads a non-zero result as "close the connection" */
          message: (wsi, d) => {
            const socket = sockets.get(wsi);

            if(socket && d !== undefined) {
              const chunk = new Uint8Array(d);

              socket._received(chunk.length);
              handlers.data?.(socket, chunk);
            }
          },
          close: wsi => {
            const socket = sockets.get(wsi);

            if(!socket) return;
            sockets.delete(wsi);
            socket.readyState = CLOSED;
            handlers.close?.(socket);
          },
          error: (wsi, message) => {
            const socket = sockets.get(wsi);

            if(socket) handlers.error?.(socket, new Error(message));
          },
        }),
      },
    ],
  });

  let stopped = false;

  return {
    hostname: unix === undefined ? hostname : undefined,
    port: unix === undefined ? port : undefined,
    unix,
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
