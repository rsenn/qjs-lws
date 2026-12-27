/* mock-server.mjs: a model gateway stand-in for the client tests (node).

   prints one line {"url":...,"control":...} when both ports listen.
   behaviour is chosen by the request path, state is read and steered on the
   control port:

     /echo                 {conn, seq, method, bytes, sum} of the request
     /hold?id=             answers only after /release?id=
     /stream?id=           one SSE event, the rest after /release?id=
     /delay?ms=            headers after ms
     /gap?ms=              headers and one event, the end after ms
     /split                SSE with multibyte text, one byte per write
     /status?code=         error answer with retry-after
     /truncate?mode=       length | chunked: half a body, then the socket dies
     /die                  reads the request, then drops the socket
     /redirect?s=&to=      status s with location to, none without `to`; &big
                           for a body, &close for connection: close
     /seen                 {method, type, auth, custom, body} of the request
     /loop                 redirects to itself
     /close                answers with connection: close
     /big?n=               n bytes, i % 251
     /v1/chat/completions  OpenAI shaped SSE; body.model picks a variant */
import http from 'node:http';

let state;
const waiters = [];
const gates = new Map();

function fresh() {
  return { opened: 0, open: 0, peak: 0, requests: [], aborted: [] };
}

state = fresh();

const gate = id => {
  if(!gates.has(id)) {
    let release;
    const p = new Promise(r => (release = r));
    gates.set(id, { p, release });
  }

  return gates.get(id);
};

const wake = () => {
  for(const w of waiters.splice(0)) w();
};

const sse = o => `data: ${typeof o == 'string' ? o : JSON.stringify(o)}\n\n`;
const chunk = (content, finish = null) => ({ id: 'c', object: 'chat.completion.chunk', model: 'mock', choices: [{ index: 0, delta: content == null ? {} : { content }, finish_reason: finish }] });
const eventStream = res => res.writeHead(200, { 'content-type': 'text/event-stream' });

async function handle(req, res, body, info) {
  const u = new URL(req.url, 'http://x');
  const q = k => u.searchParams.get(k);
  const id = q('id');

  switch (u.pathname) {
    case '/redirect':
      res.writeHead(Number(q('s')), { ...(q('to') == null ? {} : { location: q('to') }), ...(u.searchParams.has('close') ? { connection: 'close' } : {}) });
      return res.end(u.searchParams.has('big') ? 'r'.repeat(100000) : 'moved');

    case '/loop':
      res.writeHead(302, { location: '/loop' });
      return res.end();

    case '/seen': {
      const h = req.headers;
      return res.end(JSON.stringify({ method: req.method, type: h['content-type'] ?? null, auth: h.authorization ?? null, custom: h['x-custom'] ?? null, body: String(Buffer.concat([body].flat())) }));
    }

    case '/echo': {
      let sum = 0;
      for(const b of body) sum = (sum + b) >>> 0;
      return res.end(JSON.stringify({ conn: info.conn, seq: info.seq, method: req.method, bytes: body.length, sum }));
    }

    case '/hold':
      await gate(id).p;
      return res.end(`held ${id}`);

    case '/stream':
      eventStream(res);
      res.write(sse(`first ${id}`));
      await gate(id).p;
      return res.end(sse(`last ${id}`));

    case '/delay':
      return void setTimeout(() => res.end('late'), Number(q('ms')));

    case '/gap':
      eventStream(res);
      res.write(sse('before'));
      return void setTimeout(() => res.end(sse('after')), Number(q('ms')));

    case '/split': {
      eventStream(res);
      const bytes = Buffer.from(sse('grüße 🚀 漢字'));
      for(const b of bytes) {
        res.write(Buffer.from([b]));
        await new Promise(r => setImmediate(r));
      }
      return res.end();
    }

    case '/status':
      res.writeHead(Number(q('code')), { 'retry-after': '7', 'content-type': 'application/json' });
      return res.end('{"error":{"message":"mock says no"}}');

    case '/truncate':
      res.writeHead(200, q('mode') == 'length' ? { 'content-length': '1000' } : {});
      return void res.write('x'.repeat(500), () => setTimeout(() => res.socket.destroy(), 20));

    case '/die':
      return void req.socket.destroy();

    case '/close':
      res.setHeader('connection', 'close');
      return res.end('bye');

    case '/big': {
      const n = Number(q('n'));
      const data = Buffer.alloc(n);
      for(let i = 0; i < n; i++) data[i] = i % 251;
      return res.end(data);
    }

    case '/v1/chat/completions': {
      const { model } = JSON.parse(body.toString() || '{}');
      if(model == 'status429') {
        res.writeHead(429, { 'retry-after': '7', 'content-type': 'application/json' });
        return res.end('{"error":{"message":"rate limited"}}');
      }
      if(model == 'die') return void req.socket.destroy();
      if(model.startsWith('late-')) await new Promise(r => setTimeout(r, Number(model.slice(5))));
      eventStream(res);
      res.write(sse(chunk('hello ')));
      if(model.startsWith('gate-')) await gate(model).p;
      if(model == 'truncate') return void setTimeout(() => res.socket.destroy(), 20);
      res.write(sse(chunk('world')));
      res.write(sse(chunk(null, 'stop')));
      return res.end(sse('[DONE]'));
    }

    default:
      res.writeHead(404);
      return res.end('not found');
  }
}

const server = http.createServer((req, res) => {
  const info = { path: req.url, conn: req.socket.id, seq: ++req.socket.count, method: req.method };
  const parts = [];

  state.requests.push(info);
  res.on('close', () => {
    if(!res.writableFinished) state.aborted.push(req.url);
    wake();
  });
  req.on('data', d => parts.push(d));
  req.on('end', () => {
    const body = Buffer.concat(parts);
    info.bytes = body.length;
    wake();
    handle(req, res, body, info);
  });
});

/* the gateway's own values, see freellmapi server/src/index.ts */
server.keepAliveTimeout = 75000;
server.headersTimeout = 76000;
server.requestTimeout = 0;

const sockets = new Set();

server.on('connection', s => {
  s.id = ++state.opened;
  s.count = 0;
  sockets.add(s);
  state.peak = Math.max(state.peak, ++state.open);
  s.on('close', () => {
    sockets.delete(s);
    state.open--;
    wake();
  });
});

/* a condition of /wait: arrived=n requests, open=n connections, aborted=n */
const holds = q => {
  if(q.has('arrived')) return state.requests.length >= Number(q.get('arrived'));
  if(q.has('aborted')) return state.aborted.length >= Number(q.get('aborted'));
  if(q.has('open')) return state.open <= Number(q.get('open'));
  return true;
};

const control = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const done = o => {
    res.setHeader('connection', 'close');
    res.end(JSON.stringify(o));
  };

  if(u.pathname == '/stats') return done(state);

  if(u.pathname == '/release') {
    gate(u.searchParams.get('id')).release();
    return done({});
  }

  if(u.pathname == '/reset') {
    for(const g of gates.values()) g.release();
    for(const s of sockets) s.destroy();
    return void setTimeout(() => {
      gates.clear();
      state = fresh();
      done({});
    }, 50);
  }

  /* the server closes its idle connections, as after a restart */
  if(u.pathname == '/drop') {
    for(const s of sockets) s.destroy();
    return done({});
  }

  if(u.pathname == '/wait') {
    const deadline = Date.now() + Number(u.searchParams.get('ms') ?? 3000);
    const check = () => {
      if(holds(u.searchParams)) return done({ ok: true, ...state });
      if(Date.now() >= deadline) return done({ ok: false, ...state });
      waiters.push(check);
      setTimeout(wake, 50);
    };
    return check();
  }

  res.writeHead(404);
  res.end();
});

server.listen(0, '127.0.0.1', () =>
  control.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, control: `http://127.0.0.1:${control.address().port}` }))),
);
