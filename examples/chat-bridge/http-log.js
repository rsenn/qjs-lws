/* http-log.js: logs what goes over the client's HTTP connection, both ways */
import { block, log, logging } from './log.js';

const SECRET = /^(proxy-authorization|cookie|x-api-key)$/i;
/* headers that say nothing about a request. authorization is one, so it is never written */
const BORING = /^(accept|accept-encoding|authorization|cache-control|connection|content-length|content-type|host|pragma|user-agent)$/i;

let requests = 0;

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
  if(!logging()) return;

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
    if(!logging()) return handler(req);

    const id = (req.logId = ++requests),
      t0 = Date.now(),
      url = new URL(req.url);
    let body;

    if(req.method != 'GET' && req.method != 'HEAD') {
      try {
        body = await req.text();
      } catch(e) {
        body = undefined;
      }

      /* the body can be read once, the handler parses this copy */
      req.text = async () => body;
      req.json = async () => JSON.parse(body);
    }

    const fields = {};
    for(const [k, v] of req.headers) if(!BORING.test(k)) fields[k == 'x-session-name' ? 'session' : k] = SECRET.test(k) ? '***' : v;
    const size = body ? ` ${req.headers.get('content-length') ?? body.length}B` : '';

    log('http', `#${id} > ${req.method} ${url.pathname + url.search}${size}`, fields, bodyLines(body));

    const res = await handler(req),
      stream = /event-stream/.test(res.headers.get('content-type') ?? '');

    log('http', `#${id} < ${res.status} ${Date.now() - t0}ms`, {}, stream ? [] : bodyLines(await res.clone().text()));
    return res;
  };
}
