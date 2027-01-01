/* tools over a chat page: what the model is told about them (toolPreamble) and the
   tool calls in its reply: every top level JSON object that names one of
   the tools, however the page decorated it (code block labels, copy buttons,
   ...) and however loosely the model shaped it:
     {"name":..,"arguments":{..}}  the asked-for shape
     {"name":..,"parameters":{..}} / "args" / "input"
     {"name":..,"arguments":"{..}"} arguments as a JSON string
     {"name":..,"path":".."}        flat: the keys the schema lists
     {"function":{"name":..,..}}    OpenAI shape
     <tool_call><function=..><parameter=..>value</parameter>..   Qwen xml, values coerced by the schema type
     <|DSML|invoke name=".."><|DSML|parameter name=".." string="true|false">   DeepSeek, doc/DEEPSEEK-TOOLCALL.md
   a call without the arguments its schema requires is dropped

   WRITE_FILE: and PATCH_FILE: code blocks are calls too, see doc/SPEC.md "File blocks" */

import { formatCall } from './history.js';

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

/* DeepSeek's markup, as xmlCalls(). the mark is required, a bare <invoke> in prose is no call.
   seen: one or two fullwidth bars round DSML and a space after them; the wrapper
   (tool_calls, function_calls, calls) does not matter */
const DSML = '\uff5c+DSML\uff5c+\\s*';

function dsmlCalls(text, tools) {
  const out = [];
  const re = new RegExp(`<${DSML}invoke\\s+name="([^"]+)"\\s*>`, 'g');
  const next = new RegExp(`</${DSML}invoke\\s*>|<${DSML}invoke\\s`);
  const param = new RegExp(`<${DSML}parameter\\s+name="([^"]+)"(?:\\s+string="(true|false)")?\\s*>([\\s\\S]*?)(?=</?${DSML}parameter|$)`, 'g');
  for(let m; (m = re.exec(text)); ) {
    const from = m.index + m[0].length;
    const rest = text.slice(from);
    const stop = next.exec(rest);
    const body = stop ? rest.slice(0, stop.index) : rest;
    const tool = tools.find(t => (t.function ?? t).name == m[1]);
    const props = tool ? schemaOf(tool).properties ?? {} : {};
    const args = {};
    for(const [, name, string, value] of body.matchAll(param)) {
      /* string="true" is the text as it is, "false" is json */
      if(string == 'true') args[name] = value;
      else if(string == 'false')
        try {
          args[name] = JSON.parse(value);
        } catch(e) {
          args[name] = value;
        }
      else args[name] = coerce(value, props[name]?.type);
    }
    const call = callOf({ name: m[1], arguments: args }, tools);
    const end = !stop ? text.length : from + stop.index + (stop[0].startsWith('</') ? stop[0].length : 0);
    if(call) out.push({ start: m.index, end, call });
    re.lastIndex = Math.max(end, from);
  }
  return out;
}

/* page-side function: the text of a message element, without the elements the
   site's `drop` selects. innerText loses the code fences (and keeps the labels
   of copy buttons), so they are put back from the <pre> elements, longer than
   any fence in the block */
export const PAGE_TEXT = `(el, drop) => { const hidden = drop ? [...el.querySelectorAll(drop)].map(e => [e, e.style.display]) : [];
  for(const [e] of hidden) e.style.display = 'none';
  let text = el.tagName == 'TEXTAREA' ? el.value : el.innerText; /* deepai keeps a sent prompt in one */
  let done = 0; /* a block repeating an earlier one is looked for after it */
  for(const pre of el.querySelectorAll('pre')) {
    const code = pre.querySelector('code'), raw = pre.innerText, at = text.indexOf(raw, done);
    if(!raw || at < 0) continue;
    let token = null; /* the renderer's own source of the block (React props) */
    const fiber = Object.keys(pre).find(k => k.startsWith('__reactFiber'));
    for(let f = pre[fiber], i = 0; f && i < 3 && !token; f = f.return, i++) {
      const t = f.memoizedProps?.token;
      if(t?.type == 'code' && typeof t.text == 'string') token = t;
    }
    const lang = token ? (token.lang ?? '').split(' ')[0] : (([code ?? pre, pre.parentElement?.parentElement].map(n => n?.className?.match?.(/language-([\\w+-]+)/)).find(m => m) ?? [])[1] ?? '');
    const body = (token ? token.text : (code ?? pre).innerText).replace(/\\n$/, '');
    const fence = '\\x60'.repeat(Math.max(3, ...(body.match(/^\\x60{3,}/gm) ?? []).map(f => f.length + 1)));
    const block = fence + lang + '\\n' + body + '\\n' + fence;
    text = text.slice(0, at) + block + text.slice(at + raw.length);
    done = at + block.length;
  }
  for(const [e, display] of hidden) e.style.display = display;
  return text.trim(); }`;

const WRITE_TOOLS = ['write_file', 'create_file'];
const EDIT_TOOLS = ['edit_file'];

const PARAMS = {
  path: ['path', 'file_path', 'filename', 'file'],
  content: ['content', 'text', 'contents'],
  old: ['old_string', 'old', 'old_str'],
  new: ['new_string', 'new', 'new_str']
};

/* the first tool of `names` whose schema has all of `keys`: { name, path: 'file_path', .., edits } */
function blockTool(tools, names, keys) {
  for(const t of tools) {
    const name = (t.function ?? t).name,
      props = schemaOf(t).properties ?? {};
    if(!names.includes(name)) continue;
    const out = { name, edits: !!props.edits };
    for(const k of keys) out[k] = PARAMS[k].find(p => props[p]);
    if(keys.every(k => out[k])) return out;
  }
  return null;
}

/* which file blocks the offered tools can carry out */
export const fileTools = tools => ({ write: blockTool(tools, WRITE_TOOLS, ['path', 'content']), patch: blockTool(tools, EDIT_TOOLS, ['path', 'old', 'new']) });

/* a unified diff as [{ old, new }], one per hunk */
function hunksOf(lines) {
  const first = lines.findIndex(l => l.startsWith('@@'));
  const body = first < 0 ? lines.filter(l => !/^(diff |index |--- |\+\+\+ )/.test(l)) : lines.slice(first);
  const groups = [[]];
  for(const l of body)
    if(l.startsWith('@@')) groups.push([]);
    else groups[groups.length - 1].push(l);

  const out = [];
  for(const g of groups) {
    while(g.length && g[g.length - 1] === '') g.pop();
    if(!g.length) continue;
    let was = '', is = '', last = ' ';
    for(const l of g) {
      if(l.startsWith('\\')) {
        /* "\ No newline at end of file" is about the line before it */
        if(last != '+') was = was.replace(/\n$/, '');
        if(last != '-') is = is.replace(/\n$/, '');
        continue;
      }
      const mark = l[0] == '+' || l[0] == '-' ? l[0] : ' ',
        rest = (mark != ' ' || l[0] == ' ' ? l.slice(1) : l) + '\n';
      if(mark != '+') was += rest;
      if(mark != '-') is += rest;
      last = mark;
    }
    out.push({ old: was, new: is });
  }
  return out;
}

function patchCalls(tool, path, lines) {
  let hunks = hunksOf(lines);
  if(!hunks.length) hunks = [{ old: '', new: '' }];
  const one = h => ({ [tool.old]: h.old, [tool.new]: h.new });
  if(hunks.length > 1 && tool.edits) return [{ name: tool.name, arguments: { [tool.path]: path, edits: hunks.map(one) } }];
  return hunks.map(h => ({ name: tool.name, arguments: { [tool.path]: path, ...one(h) } }));
}

/* the file blocks of a reply: { calls: [{ at, name, arguments }], text }, the
   blocks blanked in `text` so nothing inside them is read as a call. A block
   whose end is missing blanks the rest of the reply and gives no call */
function fileBlocks(text, tools) {
  const can = fileTools(tools),
    calls = [];
  const header = /^[ \t]*(?:\*\*)?(WRITE_FILE|PATCH_FILE):[ \t]*`?([^`\n]+?)`?(?:\*\*)?[ \t]*$/gm;
  for(let m; (m = header.exec(text)); ) {
    const tool = m[1] == 'WRITE_FILE' ? can.write : can.patch;
    if(!tool) continue;
    /* between header and fence only blank lines and code block labels */
    const open = /^(?:\n[^\n`~{]{0,30}){0,6}\n[ \t]*(`{3,}|~{3,})[^\n`]*\n/.exec(text.slice(header.lastIndex));
    if(!open) continue;
    const from = header.lastIndex + open[0].length;
    const close = new RegExp('(?:^|\\n)[ \\t]*' + open[1] + '[ \\t]*\\n(?:[ \\t]*\\n)*[ \\t]*END_FILE[ \\t]*(?=\\n|$)', 'g');
    close.lastIndex = from - 1;
    const c = close.exec(text);
    const end = c ? close.lastIndex : text.length;
    if(c) {
      const body = text.slice(from, Math.max(from, c.index));
      const found = m[1] == 'WRITE_FILE' ? [{ name: tool.name, arguments: { [tool.path]: m[2], [tool.content]: c.index < from ? '' : body + '\n' } }] : patchCalls(tool, m[2], body.split('\n'));
      for(const call of found) calls.push({ at: m.index, ...call });
    }
    text = text.slice(0, m.index) + ' '.repeat(end - m.index) + text.slice(end);
    header.lastIndex = end;
  }
  return { calls, text };
}

export function extractCalls(text, tools) {
  const files = fileBlocks(text, tools);
  text = files.text;
  text = text.replace(new RegExp('[' + [0xa0, 0x200b, 0x2028, 0x2029].map(c => String.fromCharCode(c)).join('') + ']', 'g'), ' '); /* rendered code blocks */
  /* a call written inside another's value is that value */
  let done = 0;
  const xml = [...xmlCalls(text, tools), ...dsmlCalls(text, tools)].sort((a, b) => a.start - b.start).filter(x => x.start >= done && (done = x.end));
  /* blank the xml calls: a JSON object inside a parameter value is no call of its own */
  for(const x of xml) text = text.slice(0, x.start) + ' '.repeat(x.end - x.start) + text.slice(x.end);
  const calls = [...files.calls, ...xml.map(x => ({ at: x.start, ...x.call }))];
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

/* an example call for the first tool, filled from its schema */
export function exampleCall(tools) {
  const t = tools[0].function ?? tools[0];
  const props = t.parameters?.properties ?? {};
  const args = {};
  for(const [k, v] of Object.entries(props))
    args[k] = v.type == 'number' || v.type == 'integer' ? 1 : v.type == 'boolean' ? true : /path|file/i.test(k) ? 'notes.txt' : 'example';
  return { name: t.name, arguments: args };
}

/* how to write a file or a patch as a code block instead of a call, '' where the tools cannot take it */
export function fileNotes(tools) {
  const { write, patch } = fileTools(tools);
  const fence = '\x60\x60\x60',
    notes = [];
  if(write) notes.push(`A new file (instead of a ${write.name} call):\n\nWRITE_FILE: \`path/to/file\`\n${fence}c\nthe whole content of the file\n${fence}\nEND_FILE`);
  if(patch) notes.push(`A change to an existing file (instead of a ${patch.name} call):\n\nPATCH_FILE: \`path/to/file\`\n${fence}diff\n@@\n unchanged line before\n-the line as it is now\n+the line as it shall be\n unchanged line after\n${fence}\nEND_FILE`);
  if(!notes.length) return '';
  return `\n\nFiles are written as code blocks, not as JSON. These shapes replace the one above for them:\n\n${notes.join('\n\n')}\n\nKeep the path in backquotes and the END_FILE line. Copy indentation and unchanged lines exactly; every hunk needs enough unchanged lines to be found once. If the content itself holds ${fence}, fence the block with four backquotes. Several blocks may follow each other; each call and each hunk gets its result, in order.`;
}

export const fileReminder = tools => {
  const { write, patch } = fileTools(tools);
  const shapes = [write && 'a new file as WRITE_FILE: `path` + code block + END_FILE', patch && 'a change as PATCH_FILE: `path` + diff block + END_FILE'].filter(Boolean);
  return shapes.length ? ` Write ${shapes.join(', ')}, not as JSON.` : '';
};

export function toolPreamble(tools, format = 'json', blocks = false) {
  const list = tools.map(t => `- ${(t.function ?? t).name}: ${(t.function ?? t).description ?? ''}\n  parameters: ${JSON.stringify((t.function ?? t).parameters ?? {})}`).join('\n');
  const ex = exampleCall(tools);
  const call = formatCall(ex.name, ex.arguments, format);
  const shape = format == 'xml' ? 'one <tool_call> element (parameter values as plain text, no quoting or escaping)' : 'one fenced block';
  return `You are the language-model engine of an automated agent. No human reads this chat: a program parses every reply you write and carries out the tool calls in it. The tools below belong to that program, not to this website, so it does not matter which tools or features this website normally has: you can use these, and you do have access to the files and the system through them. They are reachable only through these tools: a sandbox, code interpreter or file search of this website is another machine without them, so never use those.

Tools:
${list}

A tool call is your whole reply: ${shape}, nothing before or after it (one per call if you need several):

${call}

The program runs the call and answers with a message that starts with "[tool result]". Then you continue. A short worked example:

program: Task: use the tool ${ex.name} as in the example above.
you:
${call}
program: [tool result]
(whatever the tool printed)
you: (the answer, in plain text, once no further tool is needed)

Rules: never search the web, never run this website's sandbox, code interpreter or file search, never say you lack tools or file access, never describe a call in prose instead of making it, never invent what a tool would return - call it. Use only the tools listed, in exactly this format. When no tool is needed, answer in plain text.${blocks ? fileNotes(tools) : ''}`;
}

export const TOOL_REMINDER = (format = 'json', tools = null) => `\n\n(Reminder: if you need a tool, your whole reply is one ${format == 'xml' ? '<tool_call> element' : 'tool_call block'}.${tools ? fileReminder(tools) : ''} Never say you cannot use the tools; call them. The files are reachable only through them, not through this website's sandbox or file search.)`;

/* how much of a growing reply may be sent on while the request has tools: everything before what could be the start
   of a tool call (a `{`, a fence, the label some pages print before it, or the first characters of those, which
   the next poll may complete). The calls themselves are only known once the reply is whole (extractCalls) */
export function holdIndex(t) {
  let n = t.length;
  for(const m of ['{', '```', 'tool_call', '<tool_call', '<function', '<\uff5c', 'WRITE_FILE:', 'PATCH_FILE:']) {
    const i = t.indexOf(m);
    if(i >= 0 && i < n) n = i;
  }
  const head = t.slice(0, n);
  if(n == t.length) {
    for(const m of ['```', 'tool_call', '<tool_call', '<function', '<\uff5c', 'WRITE_FILE:', 'PATCH_FILE:']) {
      for(let k = Math.min(m.length - 1, n); k > 0; k--) {
        if(head.endsWith(m.slice(0, k))) return n - k;
      }
    }
    return n;
  }
  return head.trimEnd().length; /* the blank lines before a call are not content */
}
