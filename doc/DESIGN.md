# Design decisions

Cross-cutting choices that more than one document or source file depends
on. A decision that changes is corrected here in the same change.

## Socket and context registries

Rule: sockets are owned by the `LWSContext` that created them; contexts
are listed per runtime.

- Each `LWSContext` (C struct, `lws-context.h`) holds a `struct list_head
  sockets`, like its `handlers` and `timers`. `lws_context_user()` already
  leads from an lws context to it (`info.user` is the JS object, see
  `lwsjs_context_fromlws()`), so the user pointer itself stays as it is.
- A socket is added to the list of the context it is created for
  (`lws_get_context(wsi)`, or the `LWSContext` at the creation site) and
  leaves it in `socket_delete()`. When the context is freed it unlinks
  the sockets still on its list.
- There is no global socket list, so a runtime never sees the sockets of
  another one.
- Contexts sit in one list per runtime (`LWSRuntime.contexts`,
  `lws-runtime.c`). Adding and removing is locked, only the owning thread
  reads the list apart from `logLevel()`. See
  [reentrant-state.md](reentrant-state.md).
- JS API: `ctx.sockets()`, static `LWSContext.sockets()` and static getter
  `LWSContext.contexts`. `LWSSocket.list()` stays as a deprecated alias.

Why: with Bun-style wrappers (`TCPSocket`, `fetch()`) the caller has no
reference to the context or the socket, so a static entry point is needed.
`JS_SetRuntimeOpaque()` cannot hold a registry: `quickjs-libc.c` keeps its
`JSThreadState` there.

Open: a `{ vhost }` filter for `ctx.sockets()`.

## LWSContext lifetime

- A context keeps itself alive until `destroy()`: a server whose reference the
  script dropped keeps serving, and native code holds pointers to it.
- `destroy()` closes the lws context at once and releases everything else (the
  handlers, the creation info, the self-reference) from a zero timeout, as it
  may be called from a handler that is still running. Not from a job: helpers
  in this module run pending jobs while they wait.
- A destroyed context is not listed in `LWSContext.contexts`.
- lws defers a destroy called from inside its service (any handler or timer).
  The zero timeout calls `lws_context_destroy()` again. While `info.pcontext`
  is still set nothing is released.

## Socket metering: `LWSSocket.tcpInfo`

Rule (user decision 2026-12-08, "Option C"): per-socket byte counters, RTT
and TCP state come from the kernel, not from JS or lws counters, through
one getter on `LWSSocket`.

- `socket.tcpInfo` returns `{ state, bytesSent, bytesReceived, rtt,
  bufferedAmount }`, or `undefined` where the kernel offers nothing
  (non-Linux, a wsi without an fd, a non-TCP fd such as UDP or a UNIX
  socket).
- `bytesSent`, `bytesReceived`: cumulative wire bytes from `TCP_INFO`
  (`tcpi_bytes_sent`, `tcpi_bytes_received`), the very numbers
  `ss -ti` prints as `bytes_sent` / `bytes_received`, so TLS records and
  HTTP headers are counted. They are totals, never per-interval, because
  a consumer derives rates from deltas between polls. `tcpi_bytes_sent`
  and not `tcpi_bytes_acked`: parity with `ss`, and it counts what was
  sent even when not yet acknowledged.
- `rtt`: smoothed RTT in milliseconds (`tcpi_rtt` is microseconds), a
  number with fractions, as `ss` shows it.
- `state`: kernel TCP state as the `ss` name (`ESTAB`, `SYN-SENT`,
  `CLOSE-WAIT`, ...).
- `bufferedAmount`: the existing `socket.bufferedAmount`, repeated so the
  one object has the whole shape. The shape `{ bytesSent, bytesReceived,
  rtt?, bufferedAmount }` is the accessor contract: a JS-counter
  implementation (browser/WASM port, no kernel) fills the same fields and
  leaves `rtt` out.
- It is a getter that does one `getsockopt()` per access, no polling and
  no state kept in the binding. Linux only (`#ifdef __linux__`); the
  `struct tcp_info` of `<linux/tcp.h>` is used because glibc's copy ends
  before `tcpi_bytes_*`, so the call sits in its own file
  (`lws-tcpinfo.c`) that must not include `<netinet/tcp.h>`.
- `LWSContext.sockets()` is unchanged: it returns the `LWSSocket` objects,
  and a consumer reads `s.tcpInfo`, `s.local`, `s.peer`, `s.protocol`,
  `s.id` off them.
- Accepted losses against `ss`: UNIX sockets, `recvQ`, descriptors that are
  not an `LWSSocket`.
