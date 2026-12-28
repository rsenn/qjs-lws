# qjs-lws

Networking for [QuickJS](https://bellard.org/quickjs/), powered by
[libwebsockets](https://libwebsockets.org/): HTTP/1.1, HTTP/2, WebSocket,
TCP, UDP, UNIX sockets and TLS, as a client and as a server.

Documentation site: [rsenn.github.io/qjs-lws](https://rsenn.github.io/qjs-lws/)

## Introduction

qjs-lws comes in two layers:

- **`lws.so`**, the native module: libwebsockets contexts, virtual hosts and
  connections, driven by protocol callbacks.
- **`lib/`**, JavaScript on top of it, with the APIs you know from browsers
  and Bun: `fetch()`, `serve()`, `WebSocket`, `TCPSocket`, `UDPSocket`,
  `connect()`, `listen()`, streams, `URL`, and an Express-style router.

There is no service loop to write: the module registers its sockets with
QuickJS's own event loop, and a script stays alive as long as something is
open.

A web server:

```js
import { serve, Response } from 'serve';

serve({
  port: 3000,
  fetch: request => new Response(`hello ${request.url}\n`),
});
```

A request:

```js
import { fetch } from 'fetch';

const response = await fetch('https://example.com/');

console.log(response.status, await response.text());
```

The same level as libwebsockets itself, here a WebSocket echo server:

```js
import { createServer } from 'lws';

createServer({
  port: 8080,
  vhostName: 'localhost',
  protocols: [{ name: 'echo', onReceive(wsi, data) { wsi.write(data); } }],
});
```

The APIs follow their web and Bun counterparts but are not complete copies;
see [`doc/api-compatibility.md`](doc/api-compatibility.md) and `BUGS`.

## Building

You need CMake, a C compiler, OpenSSL 3 and an installed QuickJS (this
project is developed against the `cxx-designated` branch of
[rsenn/quickjs](https://github.com/rsenn/quickjs)). libwebsockets is a git
submodule and is built along with the module.

```sh
git clone https://github.com/rsenn/qjs-lws.git
cd qjs-lws
git submodule update --init --recursive

cmake -B build/release -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=/usr/local .
cmake --build build/release -j
sudo cmake --install build/release
```

This installs `lws.so`, the JavaScript libraries, and the `search` and
`chat-bridge` programs.

| CMake option          | Default | Effect |
|-----------------------|---------|--------|
| `BUILD_LIBWEBSOCKETS` | `ON`    | Build the libwebsockets submodule |
| `BUILD_SHARED`        | `ON`    | Build `lws.so` |
| `BUILD_STATIC`        | `OFF`   | Also build `lws.a` |
| `WITH_SSL`            | `ON`    | TLS support |
| `WITH_HTTP2`          | `ON`    | HTTP/2 |
| `WITH_BROTLI`         | `ON`    | Brotli stream compression |
| `WITH_MBEDTLS`        | `OFF`   | MbedTLS instead of OpenSSL (`lws.crypto` is then empty) |
| `USE_EPOLL`           | `OFF`   | Linux: one `epoll` instance instead of a handler per descriptor |
| `DEBUG_OUTPUT`        | `OFF`   | Trace every callback |
| `DO_TESTS`            | `ON`    | Register the tests with CTest |

Run the tests with `ctest --test-dir build/release`. Details, including
building QuickJS first, are in [`doc/building.md`](doc/building.md).

## Source index (for LLMs and newcomers)

Start with the index of the area you work on:

| Index | Covers |
|-------|--------|
| [`lib/INDEX.md`](lib/INDEX.md)           | The JavaScript API: which file does what |
| [`doc/INDEX.md`](doc/INDEX.md)           | Documentation by task |
| [`examples/INDEX.md`](examples/INDEX.md) | Example programs by task |

### Directories

| Directory | Content |
|-----------|---------|
| `.`                | C sources of the native module, `CMakeLists.txt` |
| [`lib/`](lib/)     | Public JavaScript API; `lib/lws/` building blocks, `lib/rpc/` JSON-RPC |
| [`doc/`](doc/)     | `doc/native/` (C module), `doc/js/` (libraries), design notes |
| [`examples/`](examples/) | Applications, among them `chat-bridge/`, `proxy/`, `dns-server/`, `crawler/` |
| [`tests/`](tests/) | `unittests/` (CTest, `run-all.sh`), `client/` (client behaviour on qjsm, bun, node), `wpt/`, `reentrant/`, integration scripts `test-*.js` |
| [`cmake/`](cmake/) | Find and build modules for dependencies, compatibility headers |
| [`patches/`](patches/) | Patches for libwebsockets (`apply-patches.sh`), `repro/` programs |
| [`tools/`](tools/) | `check-examples.js` (checks documented examples), `binding_coverage.js` |
| `libwebsockets/`   | Git submodule, third party |

### C sources

The number is the line count.

| File | Lines | Content |
|------|------:|---------|
| `lws.c`, `lws.h`                     | 1314, 321 | Module entry: exports, constants, callback names, logging; shared helpers |
| `lws-context.c`, `lws-context.h`     | 1617, 120 | `LWSContext`: creation info, client connect, timers, teardown, socket registry |
| `lws-vhost.c`, `lws-vhost.h`         |   600, 46 | `LWSVhost` and per-vhost options |
| `lws-socket.c`, `lws-socket.h`       |  2627, 85 | `LWSSocket` (wsi): write queue, HTTP responses, close, headers |
| `lws-protocol.c`, `lws-protocol.h`   |  1239, 22 | Protocol objects, dispatch of lws callbacks to JS, pollfd handling |
| `lws-mount.c`, `lws-mount.h`         |   170, 11 | HTTP mounts |
| `lws-spa.c`                          |       390 | `LWSSPA`: form and multipart upload parser |
| `lws-sockaddr46.c`, `lws-sockaddr46.h` | 440, 14 | `LWSSockAddr46`: IPv4/IPv6 addresses |
| `lws-buffer.c`, `lws-buffer.h`       |   690, 88 | `View` and `Buffer` write ranges, inflate |
| `lws-tls.c`, `lws-tls.h`             |   637, 51 | TLS options, self-signed certificates, X.509 data |
| `lws-crypto.c`, `lws-crypto.h`       |  1040, 35 | `lws.crypto`: digests, HMAC, ECDSA, key derivation |
| `lws-runtime.c`, `lws-runtime.h`     |   332, 55 | State per `JSRuntime`, log routing |
| `lws-epoll.c`, `lws-epoll.h`         |   165, 21 | Optional epoll backend (`USE_EPOLL`) |
| `lws-tcpinfo.c`, `lws-tcpinfo.h`     |    59, 16 | Kernel TCP statistics of a socket (Linux) |
| `iohandler.c`, `iohandler.h`         |   120, 12 | `os.setReadHandler`/`setWriteHandler` registration |
| `js-utils.c`, `js-utils.h`           |  742, 230 | QuickJS helpers: values, option objects, buffers |
| `cmake/quickjs-compat.h`             |       359 | One source for QuickJS and quickjs-ng |
| `cmake/diet-compat.h`                |        68 | What dietlibc lacks, for third-party code |
| `cmake/diet-lws-compat.h`            |        47 | Kernel header gaps of dietlibc, for libwebsockets |
| `patches/repro/h1-pipeline-no-keepalive.c` | 165 | Reproduces queued HTTP/1.1 requests that are never sent |
| `patches/repro/ws-deflate-large-message.c` | 194 | Reproduces lost output of large deflated messages |
| `tests/reentrant/host.c`             |       126 | Test host: `lws.so` in two JS contexts of one thread |

### Where to look

| Task | Start at |
|------|----------|
| Add a method or property to a socket | `lws-socket.c` |
| A callback reason or its arguments   | `lws-protocol.c`, `lws.c` (names) |
| A context or vhost option            | `lws-context.c`, `lws-vhost.c`, `lws-tls.c` |
| `fetch()` behaviour                  | `lib/fetch.js`, `lib/lws/protocols.js` |
| `serve()` behaviour                  | `lib/serve.js`, `lib/lws/response.js`, `lib/lws/request.js` |

### Project files

| File | Content |
|------|---------|
| `CLAUDE.md` | Working rules for coding agents |
| `TODO.md`   | Open work |
| `BUGS`      | Known bugs |
| `ChangeLog` | Changes, newest first (`ChangeLog.md` is no longer kept) |
| `LICENSE`   | MIT license |
