# TODO

## Open threads

- OPEN: Bun.listen gaps (lib/listen.js): `stop()` closes active connections, `port: 0` is not resolved to the bound port, no tls/reload/timeout.

- DONE: per-context socket registry (doc/DESIGN.md "Socket and
  context registries"): LWSContext `sockets` list, `ctx.sockets()`, static
  `LWSContext.sockets()` / `.contexts`. Postponed: a `{ vhost }` filter, a
  per-runtime context registry.

- IN PROGRESS (2026-12-08): `LWSSocket.tcpInfo`, kernel TCP_INFO metering to
  drop `ss` from the phalanx status/net panes (doc/DESIGN.md "Socket
  metering"). Steps: (1) lws-tcpinfo.c + `tcpInfo` getter in lws-socket.c
  [done], (2) test tests/unittests/test-tcpinfo.js, doc/native/LWSSocket.md,
  ChangeLog [done], (3) build + install lws.so [done, /usr/local],
  (4) tell the phalanx session that `s.tcpInfo` exists [done],
  (5) phalanx side: resources.js drops ownSockets/joinLws, repl.js poll
  loop becomes cheap [open, other repo, phalanx session]. Postponed: JS-counter fallback for
  the browser/WASM port (same `{ bytesSent, bytesReceived, bufferedAmount }`
  shape; bytesRead/bytesWritten/writableLength JS counters on Socket and
  TCPSocket are done 2026-12-09), unix sockets and recvQ (dropped on purpose).

- DONE: SSL wiring (user decisions 2026-11-26): LibreSSL dropped entirely
  (BuildLibreSSL.cmake, FindLibreSSL.cmake removed, BUILD_LIBRESSL became
  BUILD_OPENSSL), headers and libs of the OpenSSL in use pinned by the
  openssl-include overlay (BuildLibwebsockets.cmake). Verified: glibc tree
  test-crypto.js 15 of 15, musl tree builds with /opt/musl's OpenSSL 3, and
  with a LibreSSL forced onto the compiler's path (C_INCLUDE_PATH) lws-crypto.c
  still sees OpenSSL 3.0.13 with the overlay and LibreSSL without it.
  Postponed: the Deps.cmake based port of qjs-modules' Find/Build OpenSSL
  (TLS_LIBRARY, dep_resolve) was not done, since there is no second library
  to choose from; the dietlibc OpenSSL build (BuildOpenSSL.cmake, diet-compat.h)
  is untested;
  stale BUILD_LIBRESSL entries sit in old CMakeCaches.
- OPEN, other session (qjs-lws [5e1aaa]): LWSSPA open param slots (BUGS:
  lwsspa-length-open-slots, lws-spa.c) and test-rawcolor.js import path; both
  uncommitted in the working tree, do not commit them from here.
- DONE: test-ws / test-crypto import / test-imports / run-all.sh fixes
  (commit 421344d); test-socket-dangling-wsi.js and the dangling s->wsi and
  peerWriteAllowance fixes (77e5e21, 8ab64c2). Postponed: wire a valgrind run
  into run-all.sh (valgrind also reports unrelated realloc(0) noise from
  qjs-modules).

## Main quest: public API spec compliance

Every class and function in `lib/**/*.js` that corresponds to a WHATWG spec or
Bun.js API must behave as a user would expect reading those docs. Audit each
one for conformance: correct method signatures, property names, return types,
error types, iteration protocols, event semantics, and edge cases documented
in the relevant spec.

### Fetch API (WHATWG Fetch Standard)
- `fetch()` — `lib/fetch.js`
- `Request` — `lib/lws/request.js`
- `Response` — `lib/lws/response.js`
- `Headers` — `lib/lws/headers.js`
- `Body` mixin — `lib/lws/body.js`

### URL Standard (WHATWG)
- `URL` — `lib/lws/url.js`
- `URLSearchParams` — `lib/lws/url.js`

### Streams API (WHATWG)
- `ReadableStream`, `ReadableStreamDefaultReader`, `ReadableStreamBYOBReader` — `lib/lws/streams.js`
- `ReadableByteStreamController`, `ReadableStreamDefaultController` — `lib/lws/streams.js`
- `WritableStream`, `WritableStreamDefaultWriter`, `WritableStreamDefaultController` — `lib/lws/streams.js`
- `TransformStream`, `TransformStreamDefaultController` — `lib/lws/streams.js`
- `ByteLengthQueuingStrategy`, `CountQueuingStrategy` — `lib/lws/streams.js`

### WebSocket APIs
- `WebSocket` (WHATWG + Bun pub/sub) — `lib/websocket.js`
- `WebSocketStream` (Chromium API) — `lib/websocketstream.js`

### File API (W3C)
- `File` (streaming subset) — `lib/lws/multipart.js`

### Bun.js APIs
- `Bun.serve()` — `lib/serve.js` (fetch handler, websocket config, `server.upgrade()`, `server.publish()`)
- `Bun.connect()` — `lib/connect.js` (TCP and UNIX; `TCPSocket.connect()` stays TCP-only)
- `Bun.listen()` — `lib/listen.js` (TCP and UNIX; `TCPSocket.listen()` stays TCP-only)
- `Bun.udpSocket()` — `lib/udpsocket.js` (`UDPSocket`)

### Server-side (Bun/Express conventions)
- `ServerRequest`, `ServerResponse` — `lib/lws/request.js`, `lib/lws/response.js`
- `App` / `Router` — `lib/lws/app.js`
- Middleware: `json`, `urlencoded`, `raw`, `text`, `cookies`, `cors`, `logger`, `secure` — `lib/lws/middleware.js`
- `session` / `MemoryStore` — `lib/lws/session.js`

## Reference URLs

### WHATWG Specifications
- **Fetch Standard** (Request, Response, Headers, Body, fetch()): https://fetch.spec.whatwg.org/
- **URL Standard** (URL, URLSearchParams): https://url.spec.whatwg.org/
- **Streams Standard** (ReadableStream, WritableStream, TransformStream, etc.): https://streams.spec.whatwg.org/
- **DOM Standard** (EventTarget, AbortController, AbortSignal): https://dom.spec.whatwg.org/
- **WebSocket Standard** (WebSocket): https://websockets.spec.whatwg.org/
- **WebSocketStream** (Chromium proposal): https://developer.chrome.com/blog/websocketstream
- **File API** (W3C, File): https://w3c.github.io/FileAPI/

### Browser Documentation (MDN)
- **WebSocket API**: https://developer.mozilla.org/en-US/docs/Web/API/WebSocket
- **WebSocketStream API**: https://developer.mozilla.org/en-US/docs/Web/API/WebSocketStream
- **Fetch API**: https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API
- **Streams API**: https://developer.mozilla.org/en-US/docs/Web/API/Streams_API
- **EventTarget**: https://developer.mozilla.org/en-US/docs/Web/API/EventTarget

### Bun.js Documentation
- **Bun.serve()** (HTTP server): https://bun.sh/docs/runtime/http/server
- **WebSockets** (server-side WS with pub/sub): https://bun.sh/docs/runtime/http/websockets
- **Fetch** (client-side HTTP): https://bun.sh/docs/runtime/networking/fetch
- **TCP** (Bun.connect/Bun.listen, Socket): https://bun.sh/docs/runtime/networking/tcp
- **UDP** (Bun.udpSocket): https://bun.sh/docs/runtime/networking/udp
- **Sockets** (low-level TCP/UDP): https://bun.sh/docs/runtime/networking/sockets

### Deno Documentation
- **Deno.serve()**: https://docs.deno.com/api/deno/~/Deno.serve
- **Deno.connect()**: https://docs.deno.com/api/deno/~/Deno.connect
- **Deno.listen()**: https://docs.deno.com/api/deno/~/Deno.listen
- **Deno.DatagramConn** (UDP): https://docs.deno.com/api/deno/~/Deno.DatagramConn

### Node.js Documentation
- **net.Socket** (TCP client): https://nodejs.org/api/net.html#class-netsocket
- **net.Server** (TCP server): https://nodejs.org/api/net.html#class-netserver
- **dgram.Socket** (UDP): https://nodejs.org/api/dgram.html#class-dgramsocket
- **http.createServer()**: https://nodejs.org/api/http.html#httpcreateserveroptions-requestlistener

### Test Suites
- **web-platform-tests (wpt)**: https://github.com/web-platform-tests/wpt
  - Results dashboard: https://wpt.fyi/
  - Test paths:
    - `/fetch/` — Fetch API tests
    - `/url/` — URL API tests
    - `/streams/` — Streams API tests
    - `/dom/` — DOM API tests (EventTarget, AbortController, AbortSignal)
    - `/websockets/` — WebSocket API tests
    - `/FileAPI/` — File API tests

## Open Items

Spec violations are tracked individually in `BUGS`; this lists the larger
gaps.

### Bun.serve() (`lib/serve.js`)
- `server.closeIdleConnections()` returns 0, `server.reload()` is a no-op and
  `server.fetch()` answers 501: all three are admitted stubs.
- `websocket.backpressureLimit` has no default (Bun: 16 MiB) and
  `websocket.sendPings` pings only when set to `true` (Bun: default true), so
  existing servers keep their wire behaviour; make both Bun's defaults once
  that is acceptable. `closeOnBackpressureLimit`, `perMessageDeflate`,
  `maxPayloadLength` and `publishToSelf` are implemented.

### UDPSocket (`lib/udpsocket.js`)
- All socket-option methods are no-ops that return `this`: `setBroadcast`,
  `setTTL`, `setMulticastTTL`, `setMulticastLoopback`, `setMulticastInterface`,
  `addMembership`, `dropMembership`. Needs the native module to expose
  `setsockopt` (SO_BROADCAST, IP_TTL, IP_ADD/DROP_MEMBERSHIP,
  IP_MULTICAST_TTL/LOOP/IF) on the wsi's socket; the JS side is then ~80 lines.

### Build system (`CMakeLists.txt`, `cmake/`)
- The musl build (`build/x86_64-linux-musl/`) still links the host's
  `libgnutls.so` and `libquickjs.so`; only zlib, libcap, LibreSSL and brotli
  are found-or-built per toolchain (`BuildLibwebsockets.cmake`).

## Thin Layer Compatibility Strategy

The goal is to maximize compatibility with scripts written for WHATWG standards, browsers, Bun, and Deno without adding significant bloat to `lib/`.

### Compatibility Patterns to Support

**Bun Patterns** (already well-supported):
```javascript
// Bun TCP server
const server = Bun.listen({ hostname: "0.0.0.0", port: 8080, socket: { data, open, message, close } });

// Bun TCP client
const socket = await Bun.connect({ hostname: "localhost", port: 8080, socket: { data, open, message, close } });

// Bun UDP
const udp = await Bun.udpSocket({ port: 0, socket: { data, open, close } });
```

**Deno Patterns** (partially supported):
```javascript
// Deno TCP server
const listener = Deno.listen({ port: 8080 });
for await (const conn of listener) { handle(conn); }

// Deno TCP client
const conn = await Deno.connect({ hostname: "localhost", port: 8080 });

// Deno UDP
const conn = Deno.listenDatagram({ port: 8080, transport: "udp" });
```

**Node.js Patterns** (partially supported):
```javascript
// Node TCP server
const server = net.createServer(socket => { socket.on('data', chunk => { ... }); });
server.listen(8080);

// Node TCP client
const socket = net.connect(8080, 'localhost');
socket.on('data', chunk => { ... });

// Node UDP
const socket = dgram.createSocket('udp4');
socket.bind(8080);
```

### Implementation Priority

**Next** (needs native support): UDPSocket socket options and multicast (see
Open Items).

**Low priority, niche use cases:**
1. TCPSocket pause/resume (Node.js streams compatibility)
2. TCPSocket ref/unref (Node.js process lifecycle; `Bun.listen()`'s server
   handle already has `ref`/`unref`, the socket itself does not)
3. UDPSocket connect/disconnect (Node.js connected UDP sockets)
4. WebSocket binaryType 'blob' (currently only 'arraybuffer')

---

## Footnote: current repo state

- `lwsjs_callback_protocol()` in `lws-protocol.c` is a ~470-line function;
  per-reason marshaller functions would make new reasons safer to add.
- `HttpClientProtocol.connect()` buffers the full request body to know
  `content-length` before sending (no chunked-encoding path).
- `h1-late-queued-pipeline-never-promoted` (BUGS) is unreproduced with the
  current lws; confirm it against a real Ollama server, then drop the entry
  (`tests/unittests/test-fetch-idle-gap.js` guards the idle-gap case) and
  decide whether `lib/fetch.js` should keep `LCCSCF_PIPELINE` on by default.
- The installed `lws.so` (/usr/local/lib/x86_64-linux-gnu/quickjs/) predates
  the fix for logging megabyte-sized websocket messages (lws.c, stack
  overflow); reinstall it from `build/x86_64-linux-debug`.
- Root-level `tests/test-{app,client,fetch,keepalive,middleware,serve,websocket}.js`
  are not wired into `DO_TESTS` (only `tests/unittests/test-*.js` are).
- 17.4% of libwebsockets' public C API is bound (183/1054 symbols, measured
  2026-12-04 against `build/x86_64-linux-debug`); regenerate with
  `tools/binding_coverage.js`.

## Build on a fresh machine (found 2026-11-15, Termux restore)

- done: the nested quickjs configure no longer forwards CMAKE_SYSTEM_NAME on a
  native build (BuildQuickJS.cmake, synced to the other qjs-* projects and the
  quickjs-native-bindings skill), check_cflag() probes each flag on its own,
  -DTERMUX:BOOL=TRUE is typed, the nested libwebsockets build gets
  CMAKE_INSTALL_PREFIX (CMP0225) and the endif() arguments match. Still to do:
  sync the check_cflag() fix to the Checks.cmake copies of the other qjs-*
  projects, and check a real Termux configure
- configure applies patches to the libwebsockets submodule in place ("applied
  0010-cygwin-msys-no-net-route-ether-addr-len.patch" in the log): a default build writes into the
  source tree; apply on a copy in the build dir, or in a temporary clone (see
  ~/Sources/quickjs/docs/build-and-CI.md 2.1)
