# lib/ index (read this first; paths relative to lib/)
JS wrappers over the native `lws` module (C sources in the repo root). `*.js` is the public API, `lws/` the
building blocks, `rpc/` JSON-RPC. `lib/*.js` and `lib/lws/*.js` get installed; `rpc/` does not.

Task -> files:
- HTTP client: fetch.js (lws/request.js, lws/response.js, lws/body.js, lws/headers.js, lws/cookies.js)
- HTTP(+WS+raw) server, Bun.serve() shape: serve.js
- Express-style app, router, middleware, sessions: lws/app.js, lws/middleware.js, lws/session.js
- WebSocket: websocket.js (events), websocketstream.js (streams)
- TCP: tcpsocket.js, tcpsocketstream.js; Bun shape: connect.js, listen.js (also UNIX sockets)
- UDP: udpsocket.js, udpsocketstream.js
- lws callbacks to role handlers (http, ws, raw, stream): lws/protocols.js
- context creation, event loop, log level: lws/context.js; log formats: lws/log.js, logger.js
- TLS options and certificates: lws/tls.js
- web platform classes: lws/url.js, lws/streams.js, lws/events.js, lws/abort.js, lws/formdata.js
- uploads: lws/multipart.js
- subprocesses as streams: lws/subprocess-stream.js
- JSON-RPC and remote objects: rpc/
- importing https:// modules: cdn-loader.js

Public API:
serve.js 1125 - serve(): server, ServerWebSocket, pub/sub, reload, stop
websocket.js 454 - WebSocket class, client and server
websocketstream.js 175 - WebSocketStream
fetch.js 374 - fetch(), fetchSync(), connection reuse
connect.js 305 - connect(): TCP and UNIX client sockets
listen.js 162 - listen(): TCP and UNIX listeners
tcpsocket.js 533 - TCPSocket, evented, client and listener, TLS
tcpsocketstream.js 157 - TCPSocketStream
udpsocket.js 359 - UDPSocket, udpSocket(), multicast and socket options
udpsocketstream.js 127 - UDPSocketStream
logger.js 106 - RequestLogger for HTTP clients
cdn-loader.js 52 - module hooks that resolve http(s) import specifiers

lws/:
protocols.js 1027 - adapters from on<CallbackReason> to http/httpClient/ws/client/raw/stream handlers
context.js 239 - createContext(), context ref counting, byte counters, LOGFMT
tls.js 171 - generateSelfSignedCert, loadOrCreateCert, TLS option mapping
log.js 217 - parse lws log lines; human, curl and NDJSON output
util.js 178 - ready states, ConnectionError, waitWrite, safeClose, type checks
request.js 296 - Request, ServerRequest, cookie parsing
response.js 383 - Response (readonly), ServerResponse (chainable, Express style)
body.js 332 - Body mixin: text, json, bytes, blob, formData
headers.js 260 - Headers
cookies.js 83 - CookieJar of fetch()
formdata.js 172 - FormData
multipart.js 250 - streaming File, MultipartFormData
app.js 256 - App, Router, compilePath()
middleware.js 297 - json, urlencoded, raw, text, cookies, cors, logger, secure
session.js 255 - session() middleware, MemoryStore
url.js 1294 - URL, URLSearchParams (WHATWG parser)
streams.js 3948 - WHATWG streams, ported from web-streams-polyfill
stream-utils.js 170 - concat, read whole stream, pipe, sinks
events.js 242 - EventTarget, once, waitOne, on<event> properties
abort.js 200 - AbortController, AbortSignal
subprocess-stream.js 193 - SubprocessStream: child stdio as streams
byte-queue.js 45 - pull-style reads over onRawRx
simple-queue.js 157 - queue used by streams.js
list.js 490 - linked list after QuickJS's list header
assert.js 14 - assert, AssertionError
mimetypes.js 12 - extension to MIME type table

rpc/:
json-rpc-handler.js 142 - transport-free JsonRpcHandler
common.js 139 - codecs, message framing, id sequence
http-server.js 43 - handler as a fetch-style HTTP route
http-client.js 42 - call(method, params) over HTTP
socket-server.js 148 - server over WebSocket or raw TCP
socket-client.js 198 - client over WebSocket or raw TCP
remote-object-endpoint.js 254 - server side of remote objects
remote-object-factory.js 88 - client proxies of remote objects
