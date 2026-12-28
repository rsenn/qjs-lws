# doc/ index (read this first; paths relative to doc/)
native/ documents the C module `lws`, js/ the wrappers in ../lib/. README.md is the human table of contents.

Task -> docs:
- first scripts: getting-started.md
- build and install: building.md
- what the module exports: native/module.md, native/constants.md
- contexts, vhosts, sockets: native/LWSContext.md, native/LWSVhost.md, native/LWSSocket.md
- protocol handlers and callbacks: native/protocols.md, native/callbacks.md
- HTTP server and mounts: native/http-server.md, native/mounts.md, native/LWSSPA.md (forms, uploads)
- HTTP client: native/http-client.md, js/fetch-connections.md
- WebSocket: native/ws-server.md, native/ws-client.md
- raw TCP, addresses: native/raw-tcp.md, native/LWSSockAddr46.md
- TLS: native/tls.md; crypto primitives: native/crypto.md
- event loop: native/event-loop.md
- fetch/serve/WebSocket/TCPSocket wrappers: js/helpers.md, js/bun.md
- app and middleware: js/middleware.md; logging: js/logging.md
- decisions: DESIGN.md, reentrant-state.md
- conformance against web standards and Bun: api-compatibility.md

Top level:
README.md 102 - contents table, architecture diagram, quick example
getting-started.md 41 - serve, fetch, native echo server
building.md 174 - prerequisites (QuickJS, qjs-modules), CMake options, tips
DESIGN.md 83 - cross-cutting design decisions (socket registries, metering)
reentrant-state.md 199 - several runtimes and contexts per process
api-compatibility.md 623 - assessment of lib/ against WHATWG and Bun; BUGS has the current state

js/:
helpers.md 220 - the wrappers under lib/
bun.md 523 - serve(), connect(), listen(): Bun-compatible surface and limits
middleware.md 244 - App, Router, built-in middleware
logging.md 77 - log formats, LOGFMT
fetch-connections.md 87 - guarantees of httpClient() and fetch(), tested by tests/client/
fetch-cookies.md 22 - cookie rules of fetch()
fetch-decompression.md 18 - compressed responses of fetch()

native/:
module.md 132 - all exports
examples.md 265 - snippets for every role
callbacks.md 149 - LWS_CALLBACK_* reasons and signatures
constants.md 154 - exported constants
protocols.md 139 - protocol handler objects
LWSContext.md 227, LWSSocket.md 279, LWSVhost.md 76, LWSSPA.md 111, LWSSockAddr46.md 57 - the classes
tls.md 230, mounts.md 134, event-loop.md 100, crypto.md 45
raw-tcp.md 123, ws-server.md 141, ws-client.md 127, http-server.md 174, http-client.md 158
