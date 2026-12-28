# Getting started

The three levels of qjs-lws in one short script each. Build and install
first, see [building.md](building.md).

## A web server

```js
import { serve, Response } from 'serve';

serve({
  port: 3000,
  fetch: request => new Response(`hello ${request.url}\n`),
});
```

## A request

```js
import { fetch } from 'fetch';

const response = await fetch('https://example.com/');

console.log(response.status, await response.text());
```

## The native module

The same level as libwebsockets itself, here a WebSocket echo server:

```js
import { createServer } from 'lws';

createServer({
  port: 8080,
  vhostName: 'localhost',
  protocols: [{ name: 'echo', onReceive(wsi, data) { wsi.write(data); } }],
});
```

More snippets: [native/examples.md](native/examples.md).
