/**
 * history: what the bridge knows of the conversation a chat page already holds. No imports of its own (installed next
 * to chat-bridge.js, like tool-calls.js).
 *
 * A request carries the whole conversation; the open chat already holds its start, so only what is new is typed into
 * the page: a user turn, or the tool results of a tool round. See doc/DESIGN.md, "Chats the bridge creates".
 */

export const strip = c => (typeof c == 'string' ? c : (c ?? []).map(p => p.text ?? '').join(''));

/* text for one message, tool traffic flattened since web chats have none */
export function line(m, format = 'json') {
  const c = strip(m.content);
  if(m.role == 'tool') return `[tool result]\n${c}`;
  if(m.tool_calls?.length) return m.tool_calls.map(t => formatCall(t.function.name, parseArgs1(t.function.arguments), format)).join('\n');
  return c;
}

/* one call as the model is asked to write it: a json fence, or the Qwen xml (values as text, objects as JSON) */
export function formatCall(name, args, format = 'json') {
  if(format != 'xml') return '```tool_call\n' + JSON.stringify({ name, arguments: args }) + '\n```';
  const p = Object.entries(args ?? {}).map(([k, v]) => `<parameter=${k}>\n${typeof v == 'string' ? v : JSON.stringify(v)}\n</parameter>\n`).join('');
  return `<tool_call>\n<function=${name}>\n${p}</function>\n</tool_call>`;
}

function parseArgs1(a) {
  try {
    return typeof a == 'string' ? JSON.parse(a) : (a ?? {});
  } catch(e) {
    return {};
  }
}

/**
 * how many messages of the request the chat already holds, -1 when it does not hold the start of the request.
 *
 * The history of the chat must be the start of the request (same roles, same text; a tool result is not compared: a
 * client that clips old results to save context must not make every round a new chat, the page saw the real one), and
 * what follows is new input, user turns and tool results (several results of one round arrive together), never an
 * assistant turn: that would be a conversation that went another way.
 *
 * @param {object[]} history   messages known to be in the open chat
 * @param {object[]} messages  the request
 * @returns {number}
 */
export function heldPrefix(history, messages) {
  const n = history.length;

  if(!n || messages.length <= n) return -1;
  for(let i = 0; i < n; i++) if(messages[i].role != history[i].role || (messages[i].role != 'tool' && line(messages[i]) != line(history[i]))) return -1;
  for(let i = n; i < messages.length; i++) if(messages[i].role == 'assistant') return -1;

  return n;
}
