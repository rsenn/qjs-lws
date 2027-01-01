/* http-log.js: logs what goes over the client's HTTP connection, both ways */
import { block, log, logging, tapped } from './log.js';

/* the inspector asks every second and shows this log: its requests stay out */
const OWN = /^(\/v1)?\/(inspect|ui)(\/|$)/;
const SECRET = /^(proxy-authorization|cookie|x-api-key)$/i;
/* headers that say nothing about a request. authorization is one, so it is never written */
const BORING = /^(accept|accept-encoding|authorization|cache-control|connection|content-length|content-type|host|pragma|user-agent)$/i;

let requests = 0;

/* pictures sent as base64 are not text to read */
const short = text => text.replace(/(data:[^;"]*;base64,|"b64_json":\s*")[A-Za-z0-9+/=]{200,}/g, '$1...');

/* the body of a request can be read once: read here as bytes, and every reader of the handler parses those */
async function replayBody(req) {
  const bytes = await req.arrayBuffer(),
    { method, url } = req,
    /* a plain object: Headers copies nothing from these (BUGS headers-copy-empty) */
    headers = Object.fromEntries(req.headers);
  const copy = () => new Request(url, { method, headers, body: bytes });
  for(const name of ['arrayBuffer', 'bytes', 'text', 'json', 'formData', 'blob']) req[name] = () => copy()[name]();
  req.clone = copy;
  return bytes;
}

const parse = text => {
  try {
    return JSON.parse(text);
  } catch(e) {}
};

/* one chat message: its role, then its text with real newlines */
function messageLines(m) {
  const parts = Array.isArray(m.content) ? m.content.map(p => p.text ?? `<${p.type}>`).join('\n') : m.content,
    lines = [`[${m.role}]`];
  if(parts) lines.push(...block(parts, '| '));
  if(m.tool_calls) lines.push(...block(JSON.stringify(m.tool_calls, null, 2), '| '));
  return lines;
}

/* a request or reply body as payload lines */
export function bodyLines(body) {
  if(!body) return [];

  const o = parse(body);
  if(o === null || typeof o != 'object') return block(body);

  const messages = o.messages ?? (o.choices?.[0]?.message && o.choices.map(c => c.message));
  if(!Array.isArray(messages)) return block(JSON.stringify(o, null, 2));

  const lines = [];
  for(const [k, v] of Object.entries(o)) if(k != 'messages' && k != 'choices') lines.push(...block(`${k}: ${typeof v == 'string' ? v : JSON.stringify(v)}`));
  for(const m of messages) lines.push(...messageLines(m));
  return lines;
}

/* one write of a streamed reply, which may hold several server-sent events */
export function logChunk(id, data) {
  if(!logging() && !tapped()) return;

  const lines = [];
  for(const event of data.split('\n\n')) {
    if(!event) continue;
    const o = parse(event.replace(/^data: /, ''));
    if(!o) {
      lines.push(...block(event));
      continue;
    }
    if(o.error) lines.push(...block(JSON.stringify(o.error, null, 2)));
    const { delta, finish_reason } = o.choices?.[0] ?? {};
    if(delta?.content) lines.push(...block(delta.content, '| '));
    if(delta?.tool_calls) lines.push(...block(JSON.stringify(delta.tool_calls, null, 2), '| '));
    if(finish_reason) lines.push(`finish: ${finish_reason}`);
    if(o.usage) lines.push(...block(`usage: ${JSON.stringify(o.usage)}`));
    if(o.chat_bridge) lines.push(...block(`chat_bridge: ${JSON.stringify(o.chat_bridge)}`));
  }
  /* the opening chunk only names the role */
  if(lines.length) log('http', `#${id} ~`, {}, lines);
}

/* wraps a fetch handler. the request gets .logId, for logChunk() */
export function httpLogged(handler) {
  return async req => {
    if((!logging() && !tapped()) || OWN.test(new URL(req.url).pathname)) return handler(req);

    const id = (req.logId = ++requests),
      t0 = Date.now(),
      url = new URL(req.url);
    let body, length;

    if(req.method != 'GET' && req.method != 'HEAD') {
      try {
        length = (await replayBody(req)).byteLength;
        /* a form carries files as they are: only its size is logged */
        if(!/^multipart\//i.test(req.headers.get('content-type') ?? '')) body = short(await req.text());
      } catch(e) {
        body = undefined;
      }
    }

    const fields = {};
    for(const [k, v] of req.headers) if(!BORING.test(k)) fields[k == 'x-session-name' ? 'session' : k] = SECRET.test(k) ? '***' : v;
    const size = length ? ` ${length}B` : '';

    log('http', `#${id} > ${req.method} ${url.pathname + url.search}${size}`, fields, bodyLines(body));

    const res = await handler(req),
      /* a stream is logged by its writer, a picture not at all */
      skip = /event-stream|^image\//.test(res.headers.get('content-type') ?? '');

    log('http', `#${id} < ${res.status} ${Date.now() - t0}ms`, {}, skip ? [] : bodyLines(short(await res.clone().text())));
    return res;
  };
}
