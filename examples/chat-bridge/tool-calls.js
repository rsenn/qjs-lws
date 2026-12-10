/* tool calls in a chat reply: every top level JSON object that names one of
   the tools, however the page decorated it (code block labels, copy buttons,
   ...) and however loosely the model shaped it:
     {"name":..,"arguments":{..}}  the asked-for shape
     {"name":..,"parameters":{..}} / "args" / "input"
     {"name":..,"arguments":"{..}"} arguments as a JSON string
     {"name":..,"path":".."}        flat: the keys the schema lists
     {"function":{"name":..,..}}    OpenAI shape
     <tool_call><function=..><parameter=..>value</parameter>..   Qwen xml, values coerced by the schema type
   a call without the arguments its schema requires is dropped */

const ARG_KEYS = ['arguments', 'parameters', 'args', 'input'];

function schemaOf(tool) {
  return (tool.function ?? tool).parameters ?? {};
}

function callOf(o, tools) {
  if(o && typeof o.function == 'object' && o.function) o = { ...o.function, ...(o.name ? { name: o.name } : {}) };
  const name = o?.name ?? o?.tool ?? o?.tool_name;
  const tool = tools.find(t => (t.function ?? t).name == name);
  if(!tool) return null;

  const schema = schemaOf(tool), props = schema.properties ?? {};
  let args;
  for(const k of ARG_KEYS) {
    if(o[k] === undefined) continue;
    args = o[k];
    if(typeof args == 'string') {
      try {
        args = JSON.parse(args);
      } catch(e) {
        args = undefined;
      }
    }
    break;
  }
  if(args === undefined) {
    args = {};
    for(const k of Object.keys(props)) if(o[k] !== undefined) args[k] = o[k];
  }
  if(!args || typeof args != 'object' || Array.isArray(args)) return null;
  if((schema.required ?? []).some(k => args[k] === undefined)) return null;
  return { name, arguments: args };
}

/* a parameter value of the xml format: text, turned into what the schema says (a missing closing tag is no matter) */
function coerce(v, type) {
  v = v.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
  if(type == 'number' || type == 'integer') return v.trim() !== '' && Number.isFinite(+v) ? +v : v;
  if(type == 'boolean') return /^\s*(true|false)\s*$/i.test(v) ? v.trim().toLowerCase() == 'true' : v;
  if(type == 'object' || type == 'array') {
    try {
      return JSON.parse(v);
    } catch(e) {}
  }
  return v;
}

/* the xml calls of a text: [{ start, end, call }]; a call ends at its closing tag, the next call or the end of text */
function xmlCalls(text, tools) {
  const out = [];
  const re = /<function(?:=|\s+name=["']?)([^>"'\s]+)["']?\s*>/g;
  for(let m; (m = re.exec(text)); ) {
    const from = m.index + m[0].length;
    const rest = text.slice(from);
    const stop = rest.search(/<\/function>|<\/tool_call>|<function[=\s]/);
    const body = stop < 0 ? rest : rest.slice(0, stop);
    const tool = tools.find(t => (t.function ?? t).name == m[1]);
    const props = tool ? schemaOf(tool).properties ?? {} : {};
    const args = {};
    const pre = /<parameter(?:=|\s+name=["']?)([^>"'\s]+)["']?\s*>([\s\S]*?)(?=<\/parameter>|<parameter[=\s]|$)/g;
    for(let p; (p = pre.exec(body)); ) args[p[1]] = coerce(p[2], props[p[1]]?.type);
    const call = callOf({ name: m[1], arguments: args }, tools);
    const end = stop < 0 ? text.length : from + stop + (/^<\/(?:function|tool_call)>/.exec(rest.slice(stop))?.[0].length ?? 0);
    if(call) out.push({ start: m.index, end, call });
    re.lastIndex = Math.max(end, from);
  }
  return out;
}

export function extractCalls(text, tools) {
  text = text.replace(new RegExp('[' + [0xa0, 0x200b, 0x2028, 0x2029].map(c => String.fromCharCode(c)).join('') + ']', 'g'), ' '); /* rendered code blocks */
  const xml = xmlCalls(text, tools);
  /* blank the xml calls: a JSON object inside a parameter value is no call of its own */
  for(const x of xml) text = text.slice(0, x.start) + ' '.repeat(x.end - x.start) + text.slice(x.end);
  const calls = xml.map(x => ({ at: x.start, ...x.call }));
  for(let i = text.indexOf('{'); i >= 0; i = text.indexOf('{', i + 1)) {
    let depth = 0, str = false, esc = false, j = i;
    for(; j < text.length; j++) {
      const c = text[j];
      if(str) {
        if(esc) esc = false;
        else if(c == '\\') esc = true;
        else if(c == '"') str = false;
      } else if(c == '"') str = true;
      else if(c == '{') depth++;
      else if(c == '}' && --depth == 0) break;
    }
    if(depth) break;
    try {
      const call = callOf(JSON.parse(text.slice(i, j + 1)), tools);
      if(call) {
        calls.push({ at: i, ...call });
        i = j;
      }
    } catch(e) {}
  }
  return calls.sort((a, b) => a.at - b.at).map(({ at, ...call }) => call);
}
