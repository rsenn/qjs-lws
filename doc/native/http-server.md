# HTTP server

An HTTP server is an `LWSContext` with a listening `port`, an
`'http'` protocol that implements the HTTP callbacks, and a set of
mounts (`/api` → callback, `/static` → file, etc.).

## Hello world

```js
import { createServer, LWSMPRO_CALLBACK, LWS_WRITE_HTTP_FINAL } from 'lws';

createServer({
  port: 3000,
  vhostName: 'localhost',
  mounts: [{ mountpoint: '/', protocol: 'http', originProtocol: LWSMPRO_CALLBACK }],
  protocols: [{
    name: 'http',
    onHttp(wsi, uri) {
      wsi.respond(200, { 'content-type': 'text/plain' });
      wsi.write(`hello ${uri}\n`, LWS_WRITE_HTTP_FINAL);
    },
  }],
});
```

`wsi.respond(status, length?, body?, headers?)` writes the response
headers and (optionally) a body in one shot. With no Content-Length
argument it passes `LWS_ILLEGAL_HTTP_CONTENT_LEN`, asking lws to
send `Transfer-Encoding: chunked` (when the role supports it) or
to omit the header.

Over HTTP/2 the response ends when nothing more can follow. A `respond()`
without a body, made inside a handler, leaves the stream open until the
handler returns: a `write()` or `wantWrite()` before that carries the body,
without one the stream ends there. So an `async` handler has to call one of
them before its first `await`. A `respond()` outside a handler, and one with
status 204, 304, 1xx or length 0, ends the response at once.

## Inspecting the request

```js
onHttp(wsi, uri) {
  const { method, uri: u, headers } = wsi;
  console.log(method, u, headers['user-agent']);
}
```

- `wsi.method` is `'GET' | 'POST' | 'PUT' | …`
- `wsi.uri` is the path, percent-decoded
- `wsi.rawUri` is the path and query as sent, still %-encoded
- `wsi.headers` is a plain object of lowercased header names → values
- `wsi.tls` indicates TLS
- `wsi.peer` is an `LWSSockAddr46`; `wsi.peer.host` / `.port` are the
  remote endpoint

## Streaming a response

Use `wantWrite()` to drive each chunk:

```js
onHttp(wsi) {
  const obj = state(wsi);
  obj.lines = ['line 1\n', 'line 2\n', 'line 3\n'];
  wsi.respond(200, { 'content-type': 'text/plain' });
  obj.i = 0;
  wsi.wantWrite();
},
onHttpWriteable(wsi) {
  const obj = state(wsi);
  const more = obj.lines[obj.i + 1] !== undefined;
  wsi.write(obj.lines[obj.i++], more ? LWS_WRITE_HTTP : LWS_WRITE_HTTP_FINAL);
  if(more) wsi.wantWrite();
  else     return -1;
}
```

`LWS_WRITE_HTTP_FINAL` makes the binding call
`lws_http_transaction_completed()` and marks the wsi as completed —
the next non-zero return then closes the transaction.

## Reading the request body (POST/PUT)

```js
{
  name: 'http',
  onHttp(wsi)              { this.body = []; },
  onHttpBody(wsi, buf, len){ this.body.push(buf); },
  onHttpBodyCompletion(wsi){
    const all = concat(this.body);
    wsi.wantWrite(() => {
      wsi.respond(200, { 'content-type': 'text/plain' });
      wsi.write(`got ${all.byteLength} bytes\n`, LWS_WRITE_HTTP_FINAL);
      return -1;
    });
  },
}
```

For `multipart/form-data` or `application/x-www-form-urlencoded`,
use [`LWSSPA`](LWSSPA.md):

```js
import { LWSSPA } from 'lws';

const spaByWsi = new WeakMap();

{
  name: 'http',
  onFilterHttpConnection(wsi, url) {
    if(/multipart/.test(wsi.headers['content-type']))
      spaByWsi.set(wsi, new LWSSPA(wsi, {
        maxStorage: 1 << 17,
        onContent: (n, f, b) => console.log(n, f, b.byteLength),
      }));
  },
  onHttpBody(wsi, buf) { spaByWsi.get(wsi)?.process(buf, 0, buf.byteLength); },
  onHttpBodyCompletion(wsi) {
    spaByWsi.get(wsi)?.finalize();
    wsi.wantWrite(() => {
      wsi.respond(200, { 'content-type': 'text/plain' });
      wsi.write('ok\n', LWS_WRITE_HTTP_FINAL);
      return -1;
    });
  },
}
```

## Adding response headers from a hook

`onAddHeaders(wsi, args)` runs *after* `respond()` reserves the
common headers and lets you append more:

```js
onAddHeaders(wsi, args) {
  wsi.addHeader('x-served-by', 'qjs-lws', args);
}
```

`args` is an ArrayBuffer view of the native `struct lws_process_html_args`
(`p`, `len`, `max_len`). `lws.write(data, args)` appends `data` after the
current length (clamped to `max_len`) and updates it in place; lws then
moves its header pointer on by that many bytes. `args` is detached once
the callback returns - do not keep it.

## Static-file mounts and rewriting HTML

```js
createServer({
  port: 8080,
  mounts: [
    { mountpoint: '/static', origin: './public', def: 'index.html',
      originProtocol: LWSMPRO_FILE },
    { mountpoint: '/api', protocol: 'http', originProtocol: LWSMPRO_CALLBACK },
  ],
  protocols: [{ name: 'http', onHttp(wsi, uri){ /* … */ } }],
});
```

`onProcessHtml(wsi, args)` sees chunks of HTML being served from disk
through the same `args` view; `lws.write(data, args)` appends to the
chunk and grows its length, which lws then sends from the unchanged `p`.

## Returning HTTP errors

```js
onHttp(wsi, uri) {
  if(!authorized(wsi.headers)) {
    wsi.respond(401, { 'www-authenticate': 'Basic realm="x"' });
    wsi.write('unauthorized\n', LWS_WRITE_HTTP_FINAL);
    return 0;
  }
  // …
}
```
