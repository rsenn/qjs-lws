# Bun-compatible API (`lib/serve.js`, `lib/lws/response.js`, `lib/lws/request.js`, `lib/websocket.js`)

`serve()` (`lib/serve.js`) is a deliberately [Bun.serve()](https://bun.com/docs/api/http)-shaped
HTTP(+WS+raw) server, built on `createContext()`/`lib/lws/protocols.js`'s
`http()` adapter. The goal: the same application code that calls
`Bun.serve({...})` should run against qjs-lws with a single import-line
switch (`import { serve } from 'bun'` -> `import { serve } from
'qjs-lws/lib/serve.js'`), as far as lws's underlying primitives allow.

This file lists exactly what matches Bun's real API/semantics, what's
close-but-not-identical, and what's a known, documented constraint of
lws's model rather than an oversight. When something can't be made to
behave exactly like Bun, that's called out explicitly here rather than
silently shipping a different API under the same name.

## `serve(options[, fetch])`

```js
import { serve, Response } from './lib/serve.js';

const server = serve({ port: 8080 }, req => new Response('hello'));
```

Matches Bun:

- `port`, `hostname`/`host`, `tls` (`{cert, key}` - constructs an
  SSL-capable vhost; **see "TLS" below, a real vhost-construction bug
  exists right now**).
- `fetch(request, server)` - called once per HTTP request, `(request: Request)
  => Response | Promise<Response>`. The second argument is the `Server`
  this `serve()` call returns (see `server.upgrade()`/`server.publish()`
  below).
- `routes` - `{ '/path/:id': handler | Response | {GET, POST, ...} }`,
  tried before `fetch`, `req.params` populated from `:name` segments,
  method dispatch with an automatic 405 (`allow` header) and `HEAD` ->
  `GET` fallback, matching Bun.
- Returned `Server` has `.stop()`, `.port`, `.hostname`.
- A handler that throws is answered `500` with `Internal Server Error`, and
  the error is logged; `development: true` sends the stack instead.
- A response with no `content-length` header streams as
  `Transfer-Encoding: chunked` as the body is produced, not buffered
  first to compute a length - same as Bun. Set `content-length` yourself
  if you already know it and want it declared instead (streamed as-is,
  unchanged).

Not from Bun, additive (documented in `serve()`'s own doc comment,
`lib/serve.js`):

- No callback at all -> `serve()` returns an async-iterable instead
  (`for await(const x of serve({port}))`) - a lower-level escape hatch,
  not part of Bun's API.
- A request line with its headers may be 16 KiB, as in Bun and node;
  `options.maxHttpHeaderData` changes it (lws caps it at 32 KiB).
- The protocols `serve()` registers for itself cannot be named in
  `Sec-WebSocket-Protocol`.
- `options.raw` - non-HTTP-looking raw TCP connections on the same port.
- `options.mounts`/`options.protocols` - drop to lws's own mount/protocol
  config directly when the high-level API isn't enough.
- `options.{headers,html,access,auth}` - rarer server-side lws callbacks
  (`ADD_HEADERS`/`PROCESS_HTML`/`CHECK_ACCESS_RIGHTS`/
  `VERIFY_BASIC_AUTHORIZATION`) with no Bun equivalent.

## `Request`/`Response`/`Headers` (`lib/lws/request.js`, `lib/lws/response.js`, `lib/lws/headers.js`)

Standard WHATWG `fetch()` shapes (same classes `fetch()`, `lib/fetch.js`,
uses on the client side) - `new Request(url, {method, headers, body})`,
`new Response(body, {status, headers})`, `.text()`/`.json()`/
`.arrayBuffer()`/`.formData()`, `Response.json()`/`.redirect()`. A body is
read once, a second read is a `TypeError`. `formData()` parses
`application/x-www-form-urlencoded` and `multipart/form-data` (a part with a
filename becomes a file with `name`, `type`, `size`, `arrayBuffer()`,
`text()`, `stream()`), any other content type is a `TypeError`. A
`URLSearchParams` body is sent form encoded. With `fetch()` a body needs a
method other than `GET`/`HEAD`; `httpClient()` still makes it a `POST`. `Response`
also carries a couple of Express-style conveniences Bun doesn't have
(`.status(code)`/`.cookie()`/`.clearCookie()`, chainable) - additive, not a
conflict, since `status` used as a *property* (not called) is a WHATWG
`Response` method here, not a number; use `.statusCode` for the number if
you're not calling `.status(...)` as a setter.

## `server.upgrade(request, options)` - dynamic per-request WS upgrade

```js
serve({
  websocket: {
    open(ws)            { ws.subscribe('room:' + ws.data.room); },
    message(ws, data)   { ws.publish('room:' + ws.data.room, data); },
    close(ws)            {},
  },
  fetch(req, server) {
    const url = new URL(req.url);

    if(url.pathname === '/ws')     return server.upgrade(req, { data: { room: 'lobby' } }) ? undefined : new Response('upgrade failed', { status: 500 });
    if(url.pathname === '/serial') return server.upgrade(req, { data: { room: 'serial' } }) ? undefined : new Response('upgrade failed', { status: 500 });

    return new Response('plain http');
  },
});
```

Matches Bun: `fetch` decides, per request (URL/headers/auth/whatever),
whether to promote *this* connection to a WebSocket, instead of a single
fixed mountpoint chosen up front. `server.upgrade()` returns `true`/`false`
matching Bun exactly; `options.data` becomes `ws.data`, readable in
`open`/`message`/`close`, same as Bun. There's still only **one** shared
`open`/`message`/`close` handler set (configured once, at the top of
`serve()`'s own options) - exactly like Bun, which also has no
per-endpoint handlers, only per-connection `ws.data` to differentiate
behavior (as in the example above).

**Requires** `websocket` to be configured in Bun's evented shape
(`{open, message, close}`) - `.upgrade()` is a no-op returning `false`
with a plain `Class`/mountpoint-only `websocket` option, or with no
`fetch` handler (iterator-mode `serve()`) at all.

**Must be called synchronously** - before `fetch`'s first `await` if it's
`async` - matching Bun's own contract. This one isn't optional cosmetics
here: it's how `.upgrade()` is actually implemented (see "How it works"
below), and it's a hard requirement of the underlying native callback.

### How it works (and its real constraints)

lws never fires `LWS_CALLBACK_HTTP` (`fetch` normally) for a genuine
upgrade request at all - confirmed directly against lws's own
`lib/roles/http/server/server.c`: an `Upgrade` header routes straight to
`LWS_CALLBACK_HTTP_CONFIRM_UPGRADE`, then lws's own native WS handshake,
entirely bypassing the normal HTTP-request dispatch. `server.upgrade()`
is built by treating *that* callback as the "call `fetch`, see if it
upgraded" dispatch point instead - synthesizing a `Request` from the
still-unestablished connection's already-parsed headers/URL/method, and
checking - strictly synchronously - whether `fetch`'s call made
`server.upgrade()` accept.

This has two real, load-bearing consequences, not just implementation
trivia:

1. **A `fetch` that rejects an upgrade** (didn't call `.upgrade()`) has to
   answer back through the same synchronous native callback. Only a
   plain, already-in-memory `Response` returned *synchronously* (not a
   `Promise`, not a streamed body) can be sent as that reply - lws's
   contract for a confirm-upgrade rejection requires the response already
   fully written by the time the callback returns, and there is no way to
   defer that from JS. An `async fetch` (or a streamed rejection body)
   can't satisfy this, so that case hangs up the connection outright
   instead of risking a malformed response. In practice this covers the
   overwhelmingly common case (`return new Response('Unauthorized',
   {status: 401})`) fine; it's a real gap for anything fancier.

2. **Which internal protocol an accepted upgrade binds to** is resolved by
   lws by matching the client's `Sec-WebSocket-Protocol` header against the
   registered protocol *names* (or the vhost's default protocol without that
   header), independently of mount/URL. A client offering names the vhost
   does not know, as in `new WebSocket(url, ['chat', 'superchat'])`, is
   accepted by the default protocol and answered with the first name it
   offered (`chat`). With `websocket: {raw: {always: true}}` this is off and
   such a handshake fails.

### Encoded slashes in `req.url`

A `%2F` in the request path stays encoded in `req.url`, so `/a%2Fb` is one
path segment and not two. lws still matches mounts against the decoded path,
and a path that also contains `.` or `..` segments is reported decoded. The
query string is reported as the client sent it.

**Status:** implemented and confirmed working in every focused test
(a single WS endpoint, `ws.data` round-tripping correctly, a plain HTTP
request handled alongside it) - but a fuller multi-endpoint integration
test hit an unresolved hang, not yet root-caused. See `BUGS:
serve-upgrade-hangs-in-fuller-scenario` in this project's `BUGS` file
before relying on more than one `.upgrade()`-accepting endpoint per
server.

## WS pub/sub - `ws.subscribe()`/`.unsubscribe()`/`.publish()`, `server.publish()`

```js
serve({
  websocket: {
    open(ws)          { ws.subscribe('chat'); },
    message(ws, data) { ws.publish('chat', data); }, // -> everyone in 'chat' except ws itself
    close(ws)         {}, // subscriptions are dropped automatically
  },
  fetch(req, server) {
    server.publish('chat', 'a message from outside any connection'); // -> everyone in 'chat', nobody excluded
    return new Response('ok');
  },
});
```

Matches Bun's signatures and exclusion semantics exactly:

- `ws.subscribe(topic)` / `ws.unsubscribe(topic)` / `ws.isSubscribed(topic)`
- `ws.publish(topic, message)` - broadcasts to `topic`'s subscribers,
  **excluding** the calling socket (matches Bun)
- `server.publish(topic, message)` - same, but excludes nobody

A server-wide `topic -> Set<WebSocket>` registry (`TopicRegistry`,
`lib/websocket.js`) backs this - the app doesn't track its own list of
live sockets, and a closed socket's subscriptions are dropped
automatically.

**Return value note:** all three return the total bytes handed to
`wsi.write()` across every recipient - "bytes attempted", not a
confirmed-delivered count, since lws doesn't expose a per-write
backpressure/delivery result to JS the way Bun's (uWebSockets-backed)
exact accounting does. Close enough for "did this reach anyone" (`0`
means no subscribers), not for precise flow-control decisions.

Only available on the evented `WebSocket` class (`lib/websocket.js`) -
i.e. `websocket: {open, message, close}` (Bun's own shape) or a
`server.upgrade()`-accepted connection (which uses the same class
underneath). A plain `Class`/`WebSocketStream`-shaped `websocket` option
doesn't get these methods, matching how Bun's own pub/sub is specifically
a `ServerWebSocket` feature.

## Idle timeout, backpressure, TLS peer info

- `server.timeout(seconds)`, `server.timeout(request, seconds)` and the
  `idleTimeout` serve option - limits on a handler, none by default, `0` for
  none, see "Stopping and timeouts". The server-wide one is also re-armed on
  every WebSocket message.
- `maxRequestBodySize` (serve option) - bytes; a request whose
  Content-Length exceeds it is answered `413` without calling the handler.
  A chunked body that grows past it is answered `413` as well, and the
  request body stream fails with a `RangeError`. No default limit (Bun:
  128 MiB).
- `websocket.idleTimeout` - same mechanism, per-WS-handler; takes
  precedence over `server.timeout()` when both are set on the same
  connection.
- `websocket.drain(ws)` - now actually fires: `ws.send()` arms a one-shot
  native "write queue fully flushed" callback whenever it leaves data
  buffered, which dispatches the `'drain'` event.
- `WebSocket#writableNeedDrain` / `TCPSocket#writableNeedDrain` - Node's
  `socket.writableNeedDrain` equivalent (`wsi.sendPipeChoked`) - true if a
  `send()`/`write()` right now would buffer instead of going out
  immediately.
- `WebSocket#bufferedAmount` - WHATWG/Bun/Deno standard property, bytes
  still queued to be sent (`wsi.bufferedAmount`).
- TLS peer certificate info: `TCPSocket#peerCertificate`/`#tlsSessionReused`
  and `WebSocket#peerCertificate`/`#tlsSessionReused` (Node's
  `tlsSocket.getPeerCertificate()`/`.isSessionReused()` equivalents, see
  `doc/native/LWSSocket.md`). `ServerRequest` doesn't get its own copies -
  use `request.wsi.peerCertificate` via the existing `.wsi` escape hatch.

`websocket.perMessageDeflate`, `.maxPayloadLength`, `.publishToSelf`,
`.backpressureLimit`, `.closeOnBackpressureLimit` and `.sendPings` are
implemented. Differences from Bun: `backpressureLimit` has no default (unset
means no limit, Bun uses 16 MiB), a `ws.send()` that would take the queued
bytes past it is dropped (returns 0) or, with `closeOnBackpressureLimit`,
closes the connection with 1009; `sendPings` pings only when set to `true`
(Bun's default is true), every half of `idleTimeout` (120 s when unset).

## TLS

`serve({ tls: {cert, key} })` constructs an SSL-capable vhost, matching
Bun's `tls` option shape (`lib/lws/tls.js`'s `tlsContextOptions()`).
**Currently segfaults during vhost construction** - see `BUGS:
serve-tls-option-segfaults` in this project's `BUGS` file. Not
root-caused; found while verifying the streaming-response fix, out of
scope to fix as part of that work.

## `connect(options)` - Bun.connect() (`lib/connect.js`)

```js
import { connect } from './lib/connect.js';

const socket = await connect({
  unix: '/run/user/1000/o123.s',   // or { hostname, port }
  socket: { open(s) {}, data(s, bytes) {}, close(s) {}, error(s, err) {}, drain(s) {} },
  data: { id: 1 },
});
socket.write('{"op":"ping"}\n');
```

Design decisions (recorded before the implementation, 2026-12-08):

- Module `connect`, named export `connect` (also the default export), so
  qjs-modules' `lazyGlobal(Bun, 'connect', 'connect', true)` finds it.
- Target is `{ hostname, port }` (TCP) or `{ unix: path }`. lws's client
  connect treats an address starting with `+` as a UNIX socket path; the
  raw role honours it (verified: connect + echo over `+/run/user/...`).
  No fallback to the sockets module is needed.
- One shared `LWSContext` for all connect() sockets, destroyed when the last
  one closes (`ContextRefCounter`), independent of `TCPSocket`'s context.
  For a UNIX path lws completes the connect *inside* `clientConnect()`, so
  `open`/`error` run before the call returns and before the wsi is known:
  callbacks arriving for an unregistered wsi belong to the connection being
  created right now (single-threaded, `clientConnect` is synchronous).
- Handlers get a `Socket` object, not `TCPSocket`: `write(string|Uint8Array)`
  returns the bytes accepted, `end(data)` (writes `data`, then closes),
  `flush()` (no-op), `data`,
  `remoteAddress` (the path for UNIX), `readyState`.
- `data(socket, Uint8Array)` receives every raw read exactly as lws
  delivered it: no re-framing, no joining, no splitting (the ollama-repl
  control socket is newline-delimited JSON and frames it itself).
- The promise resolves after `open`; on a failed connect it rejects with an
  Error and calls `connectError(socket, err)` if given, else `error`. The
  error has `code` (`ECONNREFUSED`, `ENOTFOUND`, ...). `end` fires, before
  `close`, when the peer ends the connection, not after our own `end()`.
  Later errors call `error`. `close` fires once per socket.
- `write()` puts the bytes on the socket before it returns, as Bun does, so
  what was written survives a `process.exit()` or `stop()` in the same tick.
  lws queues what the kernel does not take (that part is lost on exit), so
  `write()` always returns the full byte count; `drain` fires once a
  write that left the pipe choked has been flushed. `end()` is graceful:
  it closes only after queued writes are out (a plain `wsi.close()` right
  after `write()` loses what the kernel did not take).
- A connect that lws fails at once (a missing UNIX path) returns NULL from
  lws_client_connect_via_info() and, by lws's contract, calls no error
  callback; `clientConnect()` therefore throws, and connect() turns that
  into the rejection plus `connectError`/`error`. `TCPSocket` also works
  over `+path` now (its 'open' is delivered on a microtask, since lws
  opens a UNIX connection inside the constructor).
- Not wired (documented gaps): `reload`, `ref`/`unref`.
- `tls` (2026-12-25): `true` or `{ ca, cert, key, rejectUnauthorized,
  serverName }`. The server certificate and its name are verified unless
  `rejectUnauthorized` is false; `serverName` defaults to `hostname`
  (`localhost` for a UNIX path). No client certificate is made up. Each TLS
  connection has its own `LWSContext`, since `ca` belongs to a context.
  `open` and the resolve come after the handshake, a failed one rejects.

## `udpSocket(options)` - Bun.udpSocket() (`lib/udpsocket.js`)

`{ port, hostname, socket: { data(socket, bytes, port, address),
error(socket, error) }, connect: { hostname, port } }`; every member is
optional. It resolves when the socket is open, `socket.port` is the local
port. `send()` takes a string, an `ArrayBuffer` or a view. A bound socket
keeps the process running until it is closed. `drain`, `sendMany()` and
`binaryType` of Bun are missing.

## `server.reload(options)`

Decided 2026-12-24: replaces `fetch`, `routes` and the `websocket` handlers
(`open`, `message`, `close`, `drain`, `ping`, `pong`), for open connections
too, and returns the server. What `options` does not name is kept. Everything
else (port, `tls`, `websocket` limits and timeouts) stays as `serve()` got it,
and a server started without evented `websocket` handlers gets none.

## `listen(options)` - Bun.listen() (`lib/listen.js`)

```js
import { listen } from './lib/listen.js';

const listener = listen({
  unix: '/run/user/1000/demo.s',   // or { hostname, port }
  socket: { open(s) {}, data(s, bytes) {}, close(s) {}, error(s, err) {}, drain(s) {} },
  data: { kind: 'demo' },
});
listener.stop();
```

Design decisions (recorded before the implementation, 2026-12-08):

- Module `listen`, named export `listen` (also default), same shim route as
  `connect`. Asked for by phalanx (web/server.js demo unix socket); only
  `listen` was requested, not udpSocket/dns/cookie.
- Target `{ hostname, port }` or `{ unix: path }`. UNIX uses lws's own
  listener (`iface: path`, `port: 0`, `LWS_SERVER_OPTION_UNIX_SOCK |
  ONLY_RAW`; verified by the test servers of test-connect.js).
- Accepted sockets are the same `Socket` class as connect()'s (exported from
  `lib/connect.js`), so `write`/`end`/`flush`/`data`/`remoteAddress`/
  `readyState` and chunk-preserving `data(socket, Uint8Array)` are identical.
  `socket.data` is `options.data`. `open` fires per accepted connection,
  `close` once per socket; `error` for errors after open; `drain` as in
  connect().
- One private `LWSContext` per listener (like `TCPSocket.listen()`): it is
  the only way to stop just this listener.
- `listener.stop(closeActiveConnections = false)` (decided 2026-12-25, Bun's
  behaviour; before, `stop()` always closed everything): the listen socket is
  closed and a UNIX socket file removed, accepted sockets stay open and the
  context is destroyed once the last one closes. `stop(true)` closes them too,
  also when called after a `stop()`. Both are deferred to a microtask, so
  they are safe inside a handler. The listen socket is closed with the
  native `vhost.closeListen()`.
- `tls` (decided 2026-12-25): the same shape as `serve()`'s (`true`, or
  `{ cert, key, ca, dir, ... }`, `lib/lws/tls.js`), for TCP and UNIX. A raw
  listener never takes plaintext on a TLS port: `rejectUnauthorized: false`
  does not add lws's allow-non-SSL and redirect-to-HTTPS option bits here.
  lws reports a connection before its
  handshake, so with `tls` `open` fires once the handshake is done, and a
  connection that fails it gets neither `open` nor `close`.
- Listener has `stop()`, `reload()`, `hostname`, `port`, `unix`, and no-op
  `ref()`/`unref()`.
- `port` is the bound port: `port: 0` picks a free one (decided 2026-12-24;
  the listener is a vhost of its own for that, lws reports the port of a
  vhost only).
- `listener.reload({ socket })` replaces the handlers, for open connections
  too; `data` stays as each socket has it (decided 2026-12-24).
- A UNIX path that already exists as a stale socket file is unlinked first;
  the file is removed again on `stop()`.
- `socket.timeout(seconds)` (connect() and listen(), decided 2026-12-24):
  after that long without a byte received or written the `timeout(socket)`
  handler runs, once per idle period; the socket stays open, ending it is
  the handler's choice (as in Bun). `0` turns it off.
- No `tls`.

## `server.closeIdleConnections()` (decided 2026-12-25)

Closes the connections of the server that have answered their request
and wait for the next one, and returns how many. "Idle" is `wsi.httpIdle`,
set natively where `lws_http_transaction_completed()` keeps the connection
(and after a served file), cleared by the next request or an upgrade, so the
JS side tracks nothing. A request being handled, a response still being
written and a WebSocket are not idle. An HTTP/2 connection is idle when it
has no stream (its streams name it as `wsi.network`); no GOAWAY is sent.

## UDP source-specific membership (decided 2026-12-25)

`addSourceSpecificMembership(source, group, iface?)` and
`drop...()` take Node's argument order, IPv4 and IPv6, with the interface
given as for `addMembership()`. A system without these socket options throws.

## Byte counters - `bytesRead`, `bytesWritten`, `writableLength`

Design decisions (recorded before the implementation, 2026-12-09):

- On the `Bun.connect()`/`Bun.listen()` `Socket` (`lib/connect.js`) and on
  `TCPSocket` (`lib/tcpsocket.js`), Node-compatible read-only getters:
  `bytesRead`, `bytesWritten`, `writableLength`. Bun's own `Socket` has no
  such getters; they follow `node:net`.
- `bytesRead` is the sum of the lengths of the chunks delivered to the
  `data`/`message` handler. `bytesWritten` is the sum of what `write()`/
  `send()` accepted (UTF-8 length for a string), as in Node it counts bytes
  handed to the stream, not bytes the kernel has sent. Both are plain JS
  counters in the wrapper, so they work on every platform; a failed write
  (`-1`) adds nothing.
- `writableLength` is the bytes lws still holds queued for the socket:
  `LWSSocket.bufferedAmount`. It is 0 when the socket has no wsi yet or is
  closed.
- Kernel-side numbers (bytes acked, rtt, state) stay in the native
  `LWSSocket.tcpInfo` (Linux only); they are not duplicated here.
- Not covered: `UDPSocket`, WebSocket (has `bufferedAmount` already).

## Known gaps not covered by this file

See `TODO.md` item 2.3/2.4 in this project (`serve()`'s section) for
smaller, longer-standing gaps against Bun: no bound-port reporting when
`port: 0` is requested, no `Bun.serve({static: {...}})`-equivalent static
file convenience (drop to `options.mounts` by hand for now), and
`HttpClientProtocol.connect()` (the client side, `fetch()`) always
buffers the whole request body up front rather than streaming an
unknown-length one.

## Certificate verification (decided 2026-12-25)

Clients verify the server certificate and host name unless told not to:
`fetch()`, `WebSocket`, `WebSocketStream` and a native `clientConnect()` of an
`https`/`wss` url or with `ssl: true`. A client that accepts anything hands
its requests and credentials to whoever answers.

- opt out per call with `tls: { rejectUnauthorized: false }` (native code:
  the `LCCSCF_ALLOW_*` and `LCCSCF_SKIP_SERVER_CERT_HOSTNAME_CHECK` flags)
- `tls: { ca }` trusts a private CA
- a redirect keeps the options of the request; credentials are not sent to
  another origin (`doc/js/fetch-connections.md`, "Redirects")

## `http1: false` (decided 2026-12-25)

HTTP/2 only, over TLS.

- `serve({ tls, http1: false })` offers only `h2` and answers no HTTP/1.x
  request or upgrade (the connection is closed); without `tls` it throws a
  `TypeError`
- `fetch(url, { http1: false })` offers only `h2`; it rejects with a
  `TypeError` for an `http:` url, and when the server does not negotiate
  `h2`, before the request is sent

## Stopping and timeouts (decided 2026-12-25)

`server.stop()` drains: the listener closes at once, the requests already
dispatched are answered, open WebSockets and raw connections stay until they
close, then the server is destroyed and the promise resolves.
`server.stop(true)` destroys at once, also during a drain.

- a request or upgrade arriving during the drain is refused (HTTP/1.x: the
  connection closes, HTTP/2: the stream is reset), else a busy client would
  keep the server up for ever
- idle connections are closed, also those that have not sent a request yet
  (except with `raw`, there they cannot be told from raw connections)
- outgoing connections of the server's context are left alone
- `stop()` itself has no deadline: an open WebSocket or an endless response keeps the
  server up, `stop(true)` ends it. No GOAWAY is sent

How long a handler may take (decided 2026-12-25):

- by default there is no limit once the whole request has arrived; slow
  request headers and bodies are still cut by lws (15 s). Bun closes after
  10 s of silence, also while the handler works; Node, like us, does not
- `idleTimeout` (serve option) and `server.timeout(seconds)` set a server-wide
  limit, `server.timeout(request, seconds)` one for that request, which wins.
  It counts while the response has not started, again from the end of a
  request body; a response being streamed is not cut
- `0` means no limit, in all three
- there is also no limit on a pause within a response, neither a handler that
  streams and goes quiet nor a client that stops reading (decided 2026-12-28,
  lws gives up after 30 s by default). Such a client holds its unsent data until
  it resumes or disconnects

Over HTTP/1.x a request's limit is on its connection, over HTTP/2 only on its
stream, where Bun takes the whole connection: our timer is a deadline, on the
connection it would cut the other requests.

`server.closeIdleConnections()` also closes HTTP/2 connections without a
stream.

## HTTP/2 in serve()

With `tls`, lws offers `h2` by ALPN and `serve()` answers HTTP/2 without
being asked (Bun needs `http2: true`). These work there: `fetch`, request
bodies, response bodies (buffered and streamed), concurrent streams, `requestIP()` and
WebSockets (RFC 8441, through `fetch()` and `server.upgrade()` like over
HTTP/1.1; a refused upgrade is a reset stream, the handler's response is not
sent). `WebSocket` itself connects with HTTP/1.1, so not to a
`serve({ http1: false })` server. Not the same as Bun, or open:

- no cleartext HTTP/2 (h2c), see `BUGS`
- a client that pauses a large response can get it reset, see `BUGS`
- the headers of a streamed response go out with its first chunk that has
  bytes: a silent event stream should send a comment line at once, else it
  does not open
- no `http2: false` to switch HTTP/2 off
- no GOAWAY: lws sends it only for a connection error and closes right after
  (`lws_h2_goaway()`, internal). Streams finishing after a GOAWAY needs a new
  call in libwebsockets (open).
