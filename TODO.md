# TODO

## Open threads

- [x] 8 serious bugs, one commit each (request.url, cookie jar, dropped headers, host header, other methods, h2c,
  empty websocket message, h2 upload). Open from them: serve-request-url-encoded-slash, and PROPFIND and other
  methods lws does not know are rejected, not sent.

- [ ] PAUSED 2026-12-27: finish the remaining BUGS entries, one commit each (a test, full build and install,
  push). Done in this round: pipeTo, headers, GET with a body, URLSearchParams, chunked 413, App HEAD,
  multipart formData (2), udpSocket. Next, C and option side (notes are in the BUGS entries): no-cache
  headers, statusText both ways, long URL, serve body close error; recheck fetch repeated response header;
  then gzip (design first), ipv4 forms, punycode. To look into and maybe ask about, as they may need a
  libwebsockets change: certificate alt names, %2F in paths, PROPFIND 501, offered websocket subprotocol,
  h2 (paused reader, node server, client streams). fetch() failing after 15 s: see BUGS. Leave open:
  the flaky tests and test-fetch-idle-gap-hang.
- [ ] fix the bug hunt findings of 2026-12-27 (BUGS; the redirect entries are done, hanging requests next). Not probed in depth: WebSocket over TLS and h2, UDP, backpressure under load, the CLI of serve.js.
- [ ] connection reuse of the client side, httpClient() and fetch() (targets: doc/js/fetch-connections.md, tests: tests/client/). Done: scenarios, OpenAIClient baseline (phalanx/tests/net/), the fetch() pool, abort, cancel and exit. Open: the h2 client entries in BUGS, idle connections of fetch() close after 5 s (T2) and response headers are awaited 15 s (T5). The migration of phalanx from httpClient() to fetch() is dropped.
- [ ] socket registries (postponed): a `{ vhost }` filter.
- [ ] `tcpInfo`: the phalanx side (`resources.js` drops `ownSockets`/`joinLws`); postponed: JS-counter fallback for wasm.
- [ ] SSL (postponed): dietlibc OpenSSL build untested.
- [ ] wire a valgrind run into `run-all.sh` (postponed).

## Main quest: public API spec compliance

- [ ] audit the classes listed below against their standards; violations go to `BUGS`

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
- [ ] `server.fetch()` answers 501 (admitted stub).
- [ ] postponed: a GOAWAY that lets streams finish (needs a libwebsockets patch), the h2c fix, the
      HTTP/2 paused reader reset (see `BUGS`), `WebSocket` over HTTP/2.
- [ ] `websocket.backpressureLimit` has no default (Bun: 16 MiB) and
  `websocket.sendPings` pings only when set to `true` (Bun: default true), so
  existing servers keep their wire behaviour; make both Bun's defaults once
  that is acceptable. `closeOnBackpressureLimit`, `perMessageDeflate`,
  `maxPayloadLength` and `publishToSelf` are implemented.

### Build system (`CMakeLists.txt`, `cmake/`)
- [ ] The musl build (`build/x86_64-linux-musl/`) still links the host's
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

**Low priority, niche use cases:**
1. TCPSocket pause/resume (Node.js streams compatibility)
2. TCPSocket ref/unref (Node.js process lifecycle; `Bun.listen()`'s server
   handle already has `ref`/`unref`, the socket itself does not)
3. UDPSocket connect/disconnect (Node.js connected UDP sockets)
4. WebSocket binaryType 'blob' (currently only 'arraybuffer')

---

## Footnote: current repo state

- [ ] `lwsjs_callback_protocol()` in `lws-protocol.c` is a ~470-line function;
  per-reason marshaller functions would make new reasons safer to add.
- [ ] `HttpClientProtocol.connect()` buffers the full request body to know
  `content-length` before sending (no chunked-encoding path).
- `h1-late-queued-pipeline-never-promoted` (BUGS) is unreproduced with the
  current lws; confirm it against a real Ollama server, then drop the entry
  (`tests/unittests/test-fetch-idle-gap.js` guards the idle-gap case) and
  decide whether `lib/fetch.js` should keep `LCCSCF_PIPELINE` on by default.
- [ ] Root-level `tests/test-{app,client,fetch,keepalive,middleware,serve,websocket}.js`
  are not wired into `DO_TESTS` (only `tests/unittests/test-*.js` are).
- 17.4% of libwebsockets' public C API is bound (183/1054 symbols, measured
  2026-12-04 against `build/x86_64-linux-debug`); regenerate with
  `tools/binding_coverage.js`.

## Build on a fresh machine (found 2026-11-15, Termux restore)

- [ ] sync the `check_cflag()` fix to the `Checks.cmake` of the other qjs-* projects, check a real Termux configure
- configure applies patches to the libwebsockets submodule in place ("applied
  0010-cygwin-msys-no-net-route-ether-addr-len.patch" in the log): a default build writes into the
  source tree; apply on a copy in the build dir, or in a temporary clone (see
  ~/Sources/quickjs/docs/build-and-CI.md 2.1)
