# qjs-lws

Networking for [QuickJS](https://bellard.org/quickjs/), powered by
[libwebsockets](https://libwebsockets.org/): HTTP/1.1, HTTP/2, WebSocket,
TCP, UDP, UNIX sockets and TLS, as a client and as a server.

Documentation site: [rsenn.github.io/qjs-lws](https://rsenn.github.io/qjs-lws/)

`lws.so` is the native module (contexts and connections, driven by protocol
callbacks). `lib/` puts browser and Bun APIs on top: `fetch()`, `serve()`,
`WebSocket`, TCP and UDP sockets, streams, `URL`, an Express-style router.
There is no service loop to write.

```js
import { serve, Response } from 'serve';

serve({ port: 3000, fetch: request => new Response('hello\n') });
```

More in [`doc/getting-started.md`](doc/getting-started.md). The APIs are not
complete copies of their web and Bun counterparts, see
[`doc/api-compatibility.md`](doc/api-compatibility.md) and [`BUGS`](BUGS).

## Building

Needs CMake, a C compiler, OpenSSL 3 and an installed QuickJS (branch
`cxx-designated` of [rsenn/quickjs](https://github.com/rsenn/quickjs)).

```sh
git clone https://github.com/rsenn/qjs-lws.git
cd qjs-lws
git submodule update --init --recursive
cmake -B build/release -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=/usr/local .
cmake --build build/release -j
sudo cmake --install build/release
ctest --test-dir build/release
```

QuickJS setup and all options: [`doc/building.md`](doc/building.md).

## How it fits together

    script -> lib/serve.js, fetch.js, ...   -> lib/lws/context.js   -> LWSContext (lws-context.c)
                                            -> lib/lws/protocols.js -> protocol objects
    QuickJS event loop (os.setReadHandler)  -> lws_service_fd()     -> libwebsockets
    libwebsockets -> lwsjs_callback_protocol() (lws-protocol.c)     -> JS handlers
    handler -> wsi.write() (lws-socket.c) -> write queue -> socket_flush() when writeable

- libwebsockets reports the descriptors it wants watched through callbacks;
  `lwsjs_callback_pollfd()` registers them (`iohandler.c`, or `lws-epoll.c`).
- State: `LWSContext` (`lws-context.h`), one `LWSSocket` per connection
  (`lws-socket.h`), per runtime records in `lws-runtime.c`; in JS the shared
  client context and cookie jar of `lib/fetch.js`.
- Self-contained JS, no `std`/`os`/`lws` imports and no module-level `let`:
  `headers.js`, `formdata.js`, `list.js`, `simple-queue.js`, `mimetypes.js`
  and `assert.js` in `lib/lws/`. No directory is free of I/O as a whole.

## Where things are

| Part | Start at |
|---|---|
| module entry, exports   | [`lws.c`](lws.c) `lwsjs_init()` |
| callback dispatch       | [`lws-protocol.c`](lws-protocol.c) `lwsjs_callback_protocol()` |
| event loop glue         | [`iohandler.c`](iohandler.c), `lwsjs_callback_pollfd()` |
| client connections      | [`lws-context.c`](lws-context.c) `lwsjs_client_connect()` |
| sending data            | [`lws-socket.c`](lws-socket.c) `socket_flush()` |
| TLS                     | [`lws-tls.c`](lws-tls.c), [`lib/lws/tls.js`](lib/lws/tls.js) |
| HTTP server             | [`lib/serve.js`](lib/serve.js) `serve()` |
| HTTP client             | [`lib/fetch.js`](lib/fetch.js) `fetch()` |
| callbacks to handlers   | [`lib/lws/protocols.js`](lib/lws/protocols.js) |
| router and middleware   | [`lib/lws/app.js`](lib/lws/app.js) |

## Source layout

[`INDEX.md`](INDEX.md) says which files to read for a task.

| Path | Content |
|---|---|
| [`lib/INDEX.md`](lib/INDEX.md)           | JavaScript API, `lib/lws/`, `lib/rpc/` |
| [`doc/INDEX.md`](doc/INDEX.md)           | documentation by task, `doc/native/`, `doc/js/` |
| [`examples/INDEX.md`](examples/INDEX.md) | `chat-bridge/`, `proxy/`, `dns-server/`, `crawler/`, ... |
| [`tests/`](tests/)                       | `unittests/`, `client/`, `wpt/`, `reentrant/`, `test-*.js` |
| [`cmake/`](cmake/), [`patches/`](patches/), [`tools/`](tools/) | build modules, libwebsockets patches, checks |

C sources (root unless a directory is given):

| Files | Content |
|---|---|
| `lws.c` `lws.h`, `lws-runtime.c` `lws-runtime.h` | module entry, logging, state per runtime |
| `lws-context.c` `lws-context.h`, `lws-vhost.c` `lws-vhost.h`, `lws-mount.c` `lws-mount.h` | contexts, vhosts, HTTP mounts |
| `lws-protocol.c` `lws-protocol.h`, `lws-socket.c` `lws-socket.h`, `lws-spa.c` | callbacks, connections, form parser |
| `lws-sockaddr46.c` `lws-sockaddr46.h`, `lws-tcpinfo.c` `lws-tcpinfo.h` | addresses, TCP statistics |
| `lws-tls.c` `lws-tls.h`, `lws-crypto.c` `lws-crypto.h` | TLS and certificates, `lws.crypto` |
| `iohandler.c` `iohandler.h`, `lws-epoll.c` `lws-epoll.h`, `lws-buffer.c` `lws-buffer.h` | event loop, write buffers |
| `js-utils.c` `js-utils.h` | QuickJS helpers |
| `cmake/quickjs-compat.h`, `cmake/diet-compat.h`, `cmake/diet-lws-compat.h` | quickjs-ng and dietlibc gaps |
| `patches/repro/h1-pipeline-no-keepalive.c`, `patches/repro/ws-deflate-large-message.c` | bug reproductions |
| `tests/reentrant/host.c` | two JS contexts on one thread |

## License

MIT, see [`LICENSE`](LICENSE). Open work: [`TODO.md`](TODO.md); changes:
[`ChangeLog`](ChangeLog); rules for coding agents: [`CLAUDE.md`](CLAUDE.md).
