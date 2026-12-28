# qjs-lws index (read this first; paths relative to repo root)
Sub-indexes: lib/INDEX.md (JavaScript API), doc/INDEX.md (documentation), examples/INDEX.md (applications).
Native module in the root (lws-<topic>.c/.h, functions lwsjs_<object>_<what>), public JS in lib/.

Jump targets (open directly, no search needed):
- module init, js_init_module: lws.c lwsjs_init()
- exported functions and constants, callback names: lws.c
- option names, camelCase fallback, js_get_property: js-utils.c
- protocol callback dispatch, onReceive and friends: lws-protocol.c lwsjs_callback_protocol(), lwsjs_callback_js()
- pollfd registration, event loop: lws-protocol.c lwsjs_callback_pollfd(), iohandler.c iohandler_set()
- context creation options, info object: lws-context.c lwsjs_context_creation_info_fromobj()
- clientConnect: lws-context.c lwsjs_client_connect()
- wsi.write, write queue, backpressure: lws-socket.c lwsjs_socket_write(), socket_flush()
- wsi.respond, HTTP response headers: lws-socket.c lwsjs_socket_respond()
- per connection state, LWSSocket struct: lws-socket.h
- logLevel, log lines per runtime: lws.c lwsjs_log_user(), lws-runtime.c
- serve(): lib/serve.js serve()
- fetch(): lib/fetch.js fetch()

Task -> files:
- configure and build: CMakeLists.txt, cmake/, doc/building.md
- unit tests: tests/unittests/ (ctest, run-all.sh), tests/reentrant/
- client behaviour on qjsm, bun, node: tests/client/run.sh, doc/js/fetch-connections.md
- web platform conformance: tests/wpt/, doc/api-compatibility.md
- libwebsockets fixes: patches/ (apply-patches.sh, repro/)
- known defects, roadmap, history: BUGS, TODO.md, ChangeLog

C sources:
lws.c 1314 - module entry, exports, constants, logging
lws.h 321 - shared inline helpers, callback reason classes
lws-context.c 1617 - LWSContext: creation, connect, timers, teardown, socket registry
lws-context.h 120 - LWSContext struct, wsi to context lookup
lws-vhost.c 600 - LWSVhost, per vhost options
lws-vhost.h 46 - LWSVhost struct
lws-protocol.c 1239 - protocol objects, callback dispatch, pollfd handling
lws-protocol.h 22 - protocol conversion functions
lws-socket.c 2627 - LWSSocket: write queue, HTTP, close, headers
lws-socket.h 85 - LWSSocket struct
lws-mount.c 170 - HTTP mounts
lws-mount.h 11 - mount conversion
lws-spa.c 390 - LWSSPA form and multipart parser
lws-sockaddr46.c 440 - LWSSockAddr46 addresses
lws-sockaddr46.h 14 - its API
lws-buffer.c 690 - View, Buffer, inflate
lws-buffer.h 88 - view and buffer structs
lws-tls.c 637 - TLS options, self signed certificates, X.509
lws-tls.h 51 - its API
lws-crypto.c 1040 - digests, HMAC, ECDSA, key derivation
lws-crypto.h 35 - documented crypto API
lws-runtime.c 332 - registry of runtimes, log routing
lws-runtime.h 55 - LWSRuntime struct
lws-epoll.c 165 - epoll backend (USE_EPOLL)
lws-epoll.h 21 - its API
lws-tcpinfo.c 59 - kernel TCP statistics (Linux)
lws-tcpinfo.h 16 - its struct
iohandler.c 120 - os.setReadHandler/setWriteHandler table
iohandler.h 12 - its API
js-utils.c 742 - values, option objects, buffers
js-utils.h 230 - inline conversions

Other directories:
cmake/quickjs-compat.h 359 - one source for QuickJS and quickjs-ng
cmake/diet-compat.h 68 - dietlibc gaps for third party code
cmake/diet-lws-compat.h 47 - dietlibc gaps for libwebsockets
patches/repro/h1-pipeline-no-keepalive.c 165 - queued HTTP/1.1 requests never sent
patches/repro/ws-deflate-large-message.c 194 - lost output of large deflated messages
tests/reentrant/host.c 126 - lws.so in two JS contexts of one thread
tools/check-examples.js - checks the documented examples
tools/binding_coverage.js - how much of libwebsockets is bound
libwebsockets/ - submodule, third party
