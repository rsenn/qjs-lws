import { clearTimeout, setTimeout } from 'os';
import createContext from './lws/context.js';
import { httpClient } from './lws/protocols.js';
import { CookieJar } from './lws/cookies.js';
import { tlsConnectFlags } from './lws/tls.js';
import { URL } from './lws/url.js';
import { ConnectionError } from './lws/util.js';
import { Request } from './lws/request.js';
import { Response } from './lws/response.js';
import { Headers } from './lws/headers.js';
import { ReadableStream } from './lws/streams.js';
import { CONTEXT_PORT_NO_LISTEN, LCCSCF_H2_PRIOR_KNOWLEDGE, LCCSCF_HTTP_NO_CACHE_CONTROL, LCCSCF_PIPELINE, LWS_SERVER_OPTION_CREATE_VHOST_SSL_CTX, LWS_SERVER_OPTION_DO_SSL_GLOBAL_INIT, LWS_SERVER_OPTION_H2_JUST_FIX_WINDOW_UPDATE_OVERFLOW, LWS_SERVER_OPTION_IGNORE_MISSING_CERT, LWSInflate, LWSVhost, runEventLoop, } from 'lws.so';

let sharedContext;
const cookieJar = new CookieJar();
const settled = new WeakMap();
/* req -> the context made for this request alone, destroyed once it is over */
const privateContexts = new WeakMap();
/* req -> the request's share of the shared context, see lease() */
const leases = new WeakMap();

const adapter = httpClient(
  (req, resp) => {
    const record = settled.get(req);
    record?.resolve(resp);
  },
  {
    done: req => {
      settled.get(req)?.unlisten?.();
      leases.get(req)?.release();
      leases.delete(req);
      const ctx = privateContexts.get(req);
      privateContexts.delete(req);
      /* later, never out of the lws callback that reports the end */
      if(ctx) setTimeout(() => ctx.destroy(), 0);
    },
    error: (req, err) => {
      if(req) {
        const record = settled.get(req);
        if(record) {
          // AbortSignal should throw AbortError, not ConnectionError
          if(record.signal?.aborted) {
            const abortError = new Error('The operation was aborted');
            abortError.name = 'AbortError';
            record.reject(abortError);
          } else {
            // Network errors should be TypeError per WHATWG spec
            const typeError = Object.assign(new TypeError(err.message), { resendable: err.resendable });
            record.reject(typeError);
          }
        }
      }
    },
  },
);

function contextOptions(tls) {
  return {
    /* a model may think for minutes, lws gives up after 15 s; the caller aborts sooner */
    timeoutSecs: 900,
    ptServBufSize: 32768, // for a request with a long url or many headers
    maxHttpHeaderData: 32768, // the most lws takes; its default 4096 is too small for e.g. github.com's headers
    ...(tls
      ? { tls }
      : {
          /* Some real servers (confirmed: unpkg.com over h2) send a WINDOW_UPDATE
             whose increment, added to our already-large initial tx credit, exceeds
             HTTP/2's 31-bit max - lws's default response is to RST_STREAM/GOAWAY
             the connection instead of clamping it (http2.c's own WINDOW_UPDATE
             handler), closing every h2 request to such a server. This vhost option
             is lws's own documented opt-in fix: clamp the credit to 0x7fffffff
             instead of erroring. See BUGS: h2-window-update-overflow-closes-connection.

             `+`, not `|`: this flag is bit 31 (1n << 31 == 2147483648), past
             JS's 32-bit bitwise-operator range - `|` first ToInt32()s it to
             -2147483648, and OR-ing that in sign-extends every bit from 31
             up through 63 once it's read back out as an int64 on the native
             side, corrupting the whole options value (confirmed: this
             actually broke plain https fetches entirely, "connect SYSCALL
             9"/EBADF, until switched to `+` here - the flags below don't
             overlap so addition is equivalent to OR without the 32-bit
             truncation). */
          options: LWS_SERVER_OPTION_DO_SSL_GLOBAL_INIT + LWS_SERVER_OPTION_CREATE_VHOST_SSL_CTX + LWS_SERVER_OPTION_IGNORE_MISSING_CERT + LWS_SERVER_OPTION_H2_JUST_FIX_WINDOW_UPDATE_OVERFLOW,
        }),
    protocols: [{ name: 'http', ...adapter }],
  };
}

const buildContext = tls => createContext(contextOptions(tls));

/* The pool of the shared context, doc/js/fetch-connections.md: libwebsockets
   reuses a connection within a vhost and queues on it while it is busy, so
   each concurrent request gets a vhost (lane) of its own. */
let lanes = [];
let inflight = 0,
  idleTimer,
  idleMs = 6000;

function newLane() {
  /* the first lane is the context's own vhost */
  const lane = { busy: false, origin: undefined, protocol: undefined, vhost: undefined };

  if(lanes.length) lane.vhost = new LWSVhost(sharedContext, { ...contextOptions(), vhostName: 'fetch' + lanes.length, port: CONTEXT_PORT_NO_LISTEN });

  lanes.push(lane);
  return lane;
}

/* the shared context goes when it was idle for longer than it keeps a connection, or a script would never end */
function release() {
  if(--inflight > 0) return;

  idleTimer = setTimeout(() => {
    const ctx = sharedContext;

    sharedContext = idleTimer = undefined;
    lanes = [];
    ctx?.destroy();
  }, idleMs);
}

/* Takes a lane for a request to `origin`. A lane keeps its `protocol`, its vhost may still hold a
   connection to any origin it served. Returns { vhost, release() }. */
function lease(origin, protocol, { keepAlive, keepWarmSecs }) {
  sharedContext ??= buildContext();

  /* without keep-alive a request has a connection of its own in any lane */
  const free = keepAlive ? lanes.filter(l => !l.busy && (l.protocol ?? protocol) === protocol) : [];
  const lane = keepAlive ? (free.find(l => l.origin === origin) ?? free[0] ?? newLane()) : undefined;
  let held = true;

  if(lane) {
    lane.busy = true;
    lane.origin = origin;
    lane.protocol = protocol;
  }

  clearTimeout(idleTimer);
  if(keepWarmSecs) idleMs = Math.max(idleMs, keepWarmSecs * 1000 + 1000);
  inflight++;

  return {
    vhost: lane?.vhost,
    /* more than one path reports the end of a request */
    release() {
      if(!held) return;

      held = false;
      if(lane) lane.busy = false;
      release();
    },
  };
}

/**
 * fetch() over a shared, kept-alive connection. When the server had already
 * announced `connection: close` (or dropped an idle connection) the request
 * that was queued onto it dies with "server closed before responding" (or,
 * when the server closes at the very moment the request goes out, "dropped")
 * before any response byte arrived; like a browser, retry it once on a fresh
 * connection. Only for a body that can be sent again (no stream), only for
 * that failure, and never when the request went out on a connection made for
 * it, since the server may have acted on it. Never for an abort.
 */
export function fetch(input, options = {}) {
  const first = fetchOnce(input, options);
  const opts = input instanceof Request ? { ...options } : options;
  const body = opts.body ?? (input instanceof Request ? input._bodyInit : undefined);
  const replayable = body == null || typeof body == 'string' || body instanceof ArrayBuffer || ArrayBuffer.isView(body);

  if(options.keepAlive === false || options.tls || !replayable) return first;

  return first.catch(e => {
    if(!(e instanceof TypeError) || !e.resendable || !/closed before responding|^dropped$/.test(e.message) || options.signal?.aborted) throw e;
    return fetchOnce(input, { ...options, keepAlive: false });
  });
}

function fetchOnce(input, options = {}) {
  // Support Request objects as first argument per WHATWG spec
  let url, requestOptions;
  if(input instanceof Request) {
    url = input.url;
    // Merge Request properties with options (options take precedence)
    requestOptions = {
      method: input.method,
      headers: input.headers,
      body: input._bodyInit,
      credentials: input.credentials,
      mode: input.mode,
      redirect: input.redirect,
      signal: input.signal,
      ...options,
    };
    requestOptions.method = options.method || input.method;
  } else {
    url = input;
    requestOptions = options;
  }

  /* httpClient() turns a body without a method into a post, fetch() must not */
  if(requestOptions.body != null && /^(get|head)$/i.test(requestOptions.method ?? 'GET')) return Promise.reject(new TypeError('fetch(): a GET or HEAD request cannot have a body'));

  const { tls, keepAlive = true, signal, credentials, pctx, http1, decompress = true, ...rest } = requestOptions;

  if(decompress) {
    const headers = new Headers(rest.headers);

    if(!headers.has('accept-encoding')) {
      headers.set('accept-encoding', 'gzip, deflate');
      rest.headers = headers;
    }
  }
  /* without keepAlive the shared context makes a connection of its own as well; a context apart is only needed for
     other tls settings, or for a caller of pctx, who destroys it */
  const shared = !tls && typeof pctx !== 'function';
  let ctx = shared ? undefined : buildContext(tls);

  if(typeof pctx === 'function') pctx(ctx);

  rest.sslConnection ??= 0;
  rest.sslConnection |= tlsConnectFlags(tls);
  if(keepAlive) rest.sslConnection |= LCCSCF_PIPELINE;
  rest.sslConnection |= LCCSCF_HTTP_NO_CACHE_CONTROL; /* lws adds pragma and cache-control: no-cache */
  rest.signal = signal;
  if(rest.h2) rest.sslConnection |= LCCSCF_H2_PRIOR_KNOWLEDGE;
  rest.alpn ??= rest.h2 === false ? 'http/1.1' : 'h2,http/1.1';

  if(http1 === false) {
    rest.alpn = 'h2';
    rest.h2Only = true;
  }

  /* the protocol asks it for every hop */
  if(credentials === 'include') rest.cookieJar = cookieJar;

  return new Promise((done, reject) => {
    const resolve = response => done(decompress ? decompressed(response) : response);
    let unlisten;
    const failed = e => {
      unlisten?.();
      if(!shared && !pctx) ctx.destroy();
      reject(e);
    };
    const abort = () => Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });

    // Check if signal is already aborted before making request
    if(signal?.aborted) return failed(abort());

    /* reject at once, whatever the request is waiting for; adapter.connect() gives it up */
    if(signal) {
      const onAbort = () => reject(abort());

      signal.addEventListener('abort', onAbort, { once: true });
      unlisten = () => signal.removeEventListener?.('abort', onAbort);
    }

    const connect = async () => {
      let share;

      if(shared) {
        const { protocol, host } = new URL(url.url ?? url);

        share = lease(`${protocol}//${host}`, `${rest.alpn} ${!!rest.h2}`, { keepAlive, keepWarmSecs: rest.keepWarmSecs });
        ctx = sharedContext;
        rest.vhost = share.vhost;
        if(rest.vhost === undefined) delete rest.vhost;
      }

      /* called by connect() before the request goes out */
      rest.started = req => {
        settled.set(req, { resolve, reject, signal, unlisten });
        if(share) leases.set(req, share);
        else if(!pctx) privateContexts.set(req, ctx);
      };

      try {
        const { wsi } = await adapter.connect(ctx, url, rest);

        rest.pwsi?.(wsi);
      } catch(e) {
        share?.release();
        throw e;
      }
    };

    connect().catch(failed);
  });
}

/* the response with its body inflated as it arrives, doc/js/fetch-decompression.md */
function decompressed(response) {
  const encoding = (response.headers.get('content-encoding') ?? '').trim().toLowerCase();

  /* 204, 304 and the answer to a HEAD carry the header without a body */
  if(!/^(x-)?gzip$|^deflate$/.test(encoding) || response.status === 204 || response.status === 304 || response.headers.get('content-length') === '0') return response;

  const source = response.body;
  const inflater = new LWSInflate();
  let reader,
    received = false;

  const body = new ReadableStream({
    async pull(controller) {
      reader ??= source.getReader();

      for(;;) {
        const { done, value } = await reader.read();

        if(done) {
          /* no bytes at all: a HEAD */
          if(received && !inflater.done) throw new TypeError('fetch(): the compressed body ended early');

          return controller.close();
        }

        received = true;

        const out = inflater.push(value);

        if(out.byteLength) return controller.enqueue(new Uint8Array(out));
      }
    },
    cancel(reason) {
      reader ??= source.getReader();

      return reader.cancel(reason);
    },
  });

  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers, url: response.url, redirected: response.redirected });
}

/**
 * Blocking variant of fetch() that returns the response body text directly,
 * for call sites that can't await a Promise - e.g. a registerHooks() "load"
 * hook (see qjs-modules/lib/module.js), which runs synchronously during
 * `import` resolution, before the runtime's own event loop is pumping.
 *
 * Drives the runtime's event loop itself (via lws.so's runEventLoop(), see
 * its doc comment in lws.c) until the request settles - runEventLoop() only
 * returns once *everything* registered with that event loop has drained,
 * not just this request, so this explicitly destroy()s its own private
 * LWSContext (captured via `pctx`) once settled, rather than leaving it for
 * GC: an LWSContext's internal "system" vhost (async DNS, netlink route
 * monitoring - see createContext()'s doc in lib/lws/context.js) keeps its
 * own sockets and a periodic service tick alive indefinitely on its own,
 * which would otherwise keep runEventLoop() from ever returning even after
 * this one request finishes (confirmed: the request completed in ~60ms but
 * the process hung afterward until destroy() was added here).
 *
 * @param {string} url
 * @param {object} [options] Same options as fetch(), minus keepAlive (always off).
 * @returns {string} Response body text.
 */
export function fetchSync(url, options = {}) {
  let error, text, ctx;

  fetch(url, { ...options, keepAlive: false, pctx: c => (ctx = c) })
    .then(res => {
      if(!res.ok) throw new Error(`fetchSync: HTTP ${res.status} for ${url}`);
      return res.text();
    })
    .then(
      t => (text = t),
      e => (error = e),
    )
    .then(() => ctx?.destroy());

  runEventLoop();

  if(error) throw error;
  return text;
}
