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

Open: the cap for T3, and how the pool is built (`clientConnect()` cannot
choose a vhost, and libwebsockets reuses a connection per vhost).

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
