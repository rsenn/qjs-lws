# Client connections: httpClient() and fetch()

What the HTTP client side has to guarantee to drive long-running model requests (several
agents against one gateway), and how the tests in `tests/client/` check it.
Decided 2026-12-26. The targets are not all met yet: see `BUGS`.

## Targets

| # | Target | Reason |
|---|---|---|
| T1 | A request never waits for another response to end (HTTP/1.1) | one agent's stream must not stall the others |
| T2 | An idle connection is reused, and stays open longer than the pause between two agent turns | no handshake per turn |
| T3 | Connections per origin are bounded; no burst of reconnects | the gateway is shared |
| T4 | A request is sent twice only if the first one went out on a reused connection the server had closed | a chat POST costs quota |
| T5 | No response timeout of its own below 15 minutes; the caller aborts | a model may think for minutes |
| T6 | Abort fails its own request only, at any stage | agents are independent |
| T7 | A broken response is an error, never a short body | a truncated answer must not look complete |
| T8 | Sockets, contexts and listeners do not grow with the number of requests | agents run for days |

Not covered yet: TLS and HTTP/2 to remote providers (most clients talk to
`https:` hosts), so the mock server still needs both.

## The pool of fetch()

libwebsockets reuses a connection per vhost, and queues a request on it while
it is busy. So the shared context of `fetch()` has a vhost per concurrent
request (a "lane"), chosen with `clientConnect({ vhost })`:

- a lane carries one request at a time; a free lane last used for the same
  origin is preferred, a new one is made when none is free
- a lane keeps the protocol of its first request (`h2`, `alpn`, `http1`) and
  serves only requests of the same one: a free lane may still hold a
  connection to any origin it served, and `h2: false` must not go out over an
  h2 connection
- there is no cap: a cap would make requests wait (T1), so the number of
  connections is the peak number of concurrent requests (T3), per protocol
- HTTP/2 gets no special case: `fetch()` does not multiplex requests onto one
  connection. `httpClient()` with `LCCSCF_PIPELINE` can, requests started at
  the same time only share it if `alpn` offers `http/1.1` besides `h2`
- abort and `body.cancel()` close the connection of their own request only

## The process ends by itself

QuickJS cannot unref a handle, so the shared context is destroyed when no
request has been in flight for the keep-warm time (6 s, or `keepWarmSecs` + 1):
a script ends that long after its last request, and a pause shorter than that
keeps the connections.

## One connection for several streams

Needs HTTP/2 on the server. The freellmapi gateway (port 3001) speaks plain
HTTP/1.1 only (probed 2026-12-26: prior knowledge fails, `Upgrade: h2c` is
ignored), so against it each concurrent stream needs its own connection.

## Tests

`tests/client/mock-server.mjs` is a separate `node:http` process (not
`serve()`, so server bugs of ours cannot hide client bugs). It counts
connections and requests and holds responses until the test releases them,
so results depend on order and counts, not on sleeps. The scenarios use only
`fetch()`, streams and `AbortController`, and run on qjsm, Bun and Node.
Checks that need `/proc` or `lws` are kept apart. Tests against the real
gateway are opt-in (`GATEWAY_URL`) and read-only by default.

## Host header

A `host` header of the caller replaces the one made from the URL. lws takes one
value for the header, the SNI and the certificate check, so over https the
certificate is checked against that name, as in Node and Bun. Do not forward a
`host` header you did not choose.

## Redirects

libwebsockets does not follow them (`LCCSCF_HTTP_NO_FOLLOW_REDIRECT`):
`HttpClientProtocol` gets the 3xx response and follows it as the Fetch standard
says, for `fetch()` and `httpClient()` alike (decided 2026-12-27):

- 301, 302, 303, 307, 308 with a `Location`; without one the 3xx is the response
- the next request is made once the 3xx response is over
- `redirect: 'manual'` hands out the 3xx response, `redirect: 'error'` rejects
  with TypeError; at most 20 redirects, then TypeError
- 303 (except HEAD), and 301/302 after a POST, become a GET without body and
  without the `content-*` headers of the body; otherwise method and body are kept
- to another origin, `authorization`, `proxy-authorization`, `cookie` and `host`
  are not sent along, nor are `authUsername`/`authPassword`; the options that say
  where to connect (`host`, `address`, ...) apply to the first request only
- a request that was redirected is never retried from its first url
