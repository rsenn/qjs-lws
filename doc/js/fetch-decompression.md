# Compressed responses of `fetch()`

Decided 2026-12-27.

- `fetch()` sends `accept-encoding: gzip, deflate`, unless the caller set the
  header.
- A response with `content-encoding: gzip`, `x-gzip` or `deflate` (with or
  without the zlib header) is decompressed as it arrives, so a stream of
  events is not held back. Brotli is not asked for and not decoded.
- `response.headers` stay as the server sent them, `content-length` is that of
  the compressed body, as in browsers.
- A body which ends before the compressed stream does is a `TypeError`, as is
  one which is not what its `content-encoding` says.
- `decompress: false` (as in Bun) hands the body out as received.
- `httpClient()` does not decompress.
- Inflating is `LWSInflate` of `lws.so` (zlib, which libwebsockets links
  already): `push(buffer)` returns what came out, `done` is true at the end of
  the stream.
