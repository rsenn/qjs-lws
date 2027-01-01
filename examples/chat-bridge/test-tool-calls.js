import { exampleCall, extractCalls, fileTools, holdIndex, toolPreamble, TOOL_REMINDER, PAGE_TEXT } from './tool-calls.js';

const tools = [
  { type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: {}, offset: {} }, required: ['path'] } } },
  { type: 'function', function: { name: 'add', parameters: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] } } },
  { type: 'function', function: { name: 'now', parameters: { type: 'object', properties: {} } } }
];
let fail = 0;
const t = (label, text, want) => {
  const got = JSON.stringify(extractCalls(text, tools));
  if(got != JSON.stringify(want)) { fail++; console.log('FAIL', label, got); } else console.log('ok  ', label);
};
const rf = { name: 'read_file', arguments: { path: 'slug.js' } };

t('standard', '```tool_call\n{"name":"read_file","arguments":{"path":"slug.js"}}\n```', [rf]);
t('flat + ui text', 'tool_call\nKopieren\nHerunterladen\n{"name": "read_file", "path": "slug.js"}', [rf]);
t('parameters', '{"name":"read_file","parameters":{"path":"slug.js"}}', [rf]);
t('args', '{"name":"read_file","args":{"path":"slug.js"}}', [rf]);
t('string arguments', '{"name":"read_file","arguments":"{\\"path\\":\\"slug.js\\"}"}', [rf]);
t('openai shape', '{"type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"slug.js\\"}"}}', [rf]);
t('tool key', '{"tool":"read_file","arguments":{"path":"slug.js"}}', [rf]);
t('empty args, required', '{"name":"read_file","arguments":{}}', []);
t('empty args, none required', '{"name":"now","arguments":{}}', [{ name: 'now', arguments: {} }]);
t('flat, none required', '{"name":"now"}', [{ name: 'now', arguments: {} }]);
t('unknown tool', '{"name":"rm","arguments":{"path":"/"}}', []);
t('two calls', '{"name":"add","a":1,"b":2}\n```\n{"name":"read_file","path":"x"}', [{ name: 'add', arguments: { a: 1, b: 2 } }, { name: 'read_file', arguments: { path: 'x' } }]);
t('flat ignores foreign keys', '{"name":"read_file","path":"x","bogus":1}', [{ name: 'read_file', arguments: { path: 'x' } }]);
t('prose with braces', 'use {curly} braces', []);

const xml = (name, ...ps) => `<tool_call>\n<function=${name}>\n${ps.map(([k, v]) => `<parameter=${k}>\n${v}\n</parameter>\n`).join('')}</function>\n</tool_call>`;
t('xml', xml('read_file', ['path', 'slug.js']), [rf]);
t('xml, the reported sample', '<tool_call>\n<function=read_file>\n<parameter=path>\ncat /tmp/x.txt | nl | sed -n \'1,150p\'\n</parameter>\n</function>\n</tool_call>', [{ name: 'read_file', arguments: { path: "cat /tmp/x.txt | nl | sed -n '1,150p'" } }]);
t('xml, numbers by schema', xml('add', ['a', '1'], ['b', '2.5']), [{ name: 'add', arguments: { a: 1, b: 2.5 } }]);
t('xml, one line values', '<tool_call><function=read_file><parameter=path>slug.js</parameter></function></tool_call>', [rf]);
t('xml, no closing tags', '<tool_call>\n<function=read_file>\n<parameter=path>\nslug.js\n', [rf]);
t('xml, text before', 'Let me look.\n' + xml('read_file', ['path', 'slug.js']), [rf]);
t('xml, multi-line value kept', xml('read_file', ['path', 'a\n  b "q" \\ {x}']), [{ name: 'read_file', arguments: { path: 'a\n  b "q" \\ {x}' } }]);
t('xml, unknown tool', xml('rm', ['path', '/']), []);
t('xml, required missing', xml('read_file', ['offset', '3']), []);
t('xml, no params, none required', '<tool_call><function=now></function></tool_call>', [{ name: 'now', arguments: {} }]);
t('xml, json inside a value is no call', xml('read_file', ['path', '{"name":"add","a":1,"b":2}']), [{ name: 'read_file', arguments: { path: '{"name":"add","a":1,"b":2}' } }]);
t('xml, two calls', xml('add', ['a', '1'], ['b', '2']) + '\n' + xml('read_file', ['path', 'x']), [{ name: 'add', arguments: { a: 1, b: 2 } }, { name: 'read_file', arguments: { path: 'x' } }]);
t('xml then json, in order', xml('read_file', ['path', 'x']) + '\n{"name":"add","a":1,"b":2}', [{ name: 'read_file', arguments: { path: 'x' } }, { name: 'add', arguments: { a: 1, b: 2 } }]);
t('hermes json in tool_call tags', '<tool_call>\n{"name":"read_file","arguments":{"path":"slug.js"}}\n</tool_call>', [rf]);
/* DeepSeek DSML */
const dsml = (ps, { bar = '\uff5c', sp = '', block = 'tool_calls', name = 'read_file' } = {}) => {
  const m = `${bar}DSML${bar}${sp}`;
  return `<${m}${block}>\n<${m}invoke name="${name}">\n${ps.map(([k, v, s = 'true']) => `<${m}parameter name="${k}" string="${s}">${v}</${m}parameter>\n`).join('')}</${m}invoke>\n</${m}${block}>`;
};
const two = { bar: '\uff5c\uff5c', sp: ' ', block: 'calls' };
t('dsml v4', dsml([['path', 'slug.js']]), [rf]);
t('dsml v3.2 wrapper', dsml([['path', 'slug.js']], { block: 'function_calls' }), [rf]);
t('dsml, two bars and a space, as seen', '\n\n\n\n' + dsml([['path', 'slug.js']], two), [rf]);
t('dsml, string="false" is json', dsml([['a', '1', 'false'], ['b', '2.5', 'false']], { name: 'add' }), [{ name: 'add', arguments: { a: 1, b: 2.5 } }]);
t('dsml, string="true" kept as it is', dsml([['path', '\n {"name":"now"} <function=now>\n']]), [{ name: 'read_file', arguments: { path: '\n {"name":"now"} <function=now>\n' } }]);
t('dsml, two calls', dsml([['path', 'x']]) + '\n' + dsml([['path', 'y']], two), [{ name: 'read_file', arguments: { path: 'x' } }, { name: 'read_file', arguments: { path: 'y' } }]);
t('dsml inside an xml value is no call', xml('read_file', ['path', dsml([['path', 'y']])]), [{ name: 'read_file', arguments: { path: dsml([['path', 'y']]) } }]);
t('dsml, no closing tags', '<\uff5cDSML\uff5cinvoke name="read_file">\n<\uff5cDSML\uff5cparameter name="path" string="true">slug.js', [rf]);
t('dsml, unknown tool', dsml([['path', '/']], { name: 'rm' }), []);
t('invoke without the mark is no call', '<invoke name="read_file"><parameter name="path">x</parameter></invoke>', []);
/* file blocks */
const str = { type: 'string' };
const tool = (name, props) => ({ type: 'function', function: { name, parameters: { type: 'object', properties: Object.fromEntries(props.map(p => [p, str])), required: ['path'] } } });
const ft = [...tools, tool('write_file', ['path', 'content']), tool('edit_file', ['path', 'old_string', 'new_string', 'edits'])];
const f = (label, text, want, set = ft) => {
  const got = JSON.stringify(extractCalls(text, set));
  if(got != JSON.stringify(want)) { fail++; console.log('FAIL', label, got); } else console.log('ok  ', label);
};
const F = '```';
const nb = String.fromCharCode(0xa0);
const write = (path, content) => ({ name: 'write_file', arguments: { path, content } });
const edit = (path, old_string, new_string) => ({ name: 'edit_file', arguments: { path, old_string, new_string } });
const wf = (path, body, lang = 'c', fence = F) => `WRITE_FILE: ${path}\n${fence}${lang}\n${body}\n${fence}\nEND_FILE`;
const pf = (path, body) => `PATCH_FILE: ${path}\n${F}diff\n${body}\n${F}\nEND_FILE`;

f('write', wf('`src/__init__.py`', 'a\n\tb  \n\nc'), [write('src/__init__.py', 'a\n\tb  \n\nc\n')]);
f('write, rendered: labels before the fence', `WRITE_FILE: a.c\nc\nCopy\nDownload\n${F}\nint x;\n${F}\n\nEND_FILE`, [write('a.c', 'int x;\n')]);
f('write, inner fences', wf('d.md', `# t\n${F}sh\nls\n${F}\nmore`, 'md'), [write('d.md', `# t\n${F}sh\nls\n${F}\nmore\n`)]);
f('write, no-break spaces kept', wf('a', `x${nb}y`), [write('a', `x${nb}y\n`)]);
f('write, JSON inside is content', wf('a.json', '{"name":"add","a":1,"b":2}'), [write('a.json', '{"name":"add","a":1,"b":2}\n')]);
f('no END_FILE, nothing runs', `WRITE_FILE: a.json\n${F}\n{"name":"add","a":1,"b":2}\n${F}`, []);
f('a mention without a block', 'Use WRITE_FILE: for that.\nWRITE_FILE: x\nand prose.', []);
f('two files and a call, in order', `${wf('a', '1')}\n\n{"name":"now"}\n${wf('b', '2')}`, [write('a', '1\n'), { name: 'now', arguments: {} }, write('b', '2\n')]);
f('no write tool, no block', wf('a', '1'), [], tools);
f('patch, one hunk', pf('a.c', '--- a/a.c\n+++ b/a.c\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n\n c'), [edit('a.c', 'a\nb\n\nc\n', 'a\nB\n\nc\n')]);
f('patch, deletion', pf('a.c', '@@\n a\n-b\n c'), [edit('a.c', 'a\nb\nc\n', 'a\nc\n')]);
f('patch, a line of dashes is content', pf('q.sql', '@@\n a\n--- old\n+-- new'), [edit('q.sql', 'a\n-- old\n', 'a\n-- new\n')]);
f('patch, no newline at end', pf('a', '@@\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file'), [edit('a', 'b', 'c')]);
f('patch, two hunks in one call', pf('a', '@@\n-1\n+2\n@@\n-3\n+4'), [{ name: 'edit_file', arguments: { path: 'a', edits: [{ old_string: '1\n', new_string: '2\n' }, { old_string: '3\n', new_string: '4\n' }] } }]);
f('patch, two calls where the schema has no edits', pf('a', '@@\n-1\n+2\n@@\n-3\n+4'), [edit('a', '1\n', '2\n'), edit('a', '3\n', '4\n')], [tool('edit_file', ['path', 'old_string', 'new_string'])]);
f('patch, other parameter names', pf('a', '-1\n+2'), [{ name: 'edit_file', arguments: { file_path: 'a', old: '1\n', new: '2\n' } }], [tool('edit_file', ['file_path', 'old', 'new'])]);
f('patch with no hunk is refused by the tool', pf('a', ''), [edit('a', '', '')]);
if(fileTools(tools).write || !fileTools(ft).patch) { fail++; console.log('FAIL fileTools'); }

/* PAGE_TEXT: fences put back into what innerText gave */
const pre = body => ({ innerText: body, className: '', querySelector: () => null });
const el = (innerText, ...pres) => ({ innerText, tagName: 'DIV', querySelectorAll: () => pres });
const page = new Function(`return ${PAGE_TEXT}`)();
const same = (label, got, want) => { if(got != want) { fail++; console.log('FAIL', label, JSON.stringify(got)); } else console.log('ok  ', label); };
same('page text, a repeated block', page(el('x\nx\nx', pre('x'), pre('x')), null), `${F}\nx\n${F}\n${F}\nx\n${F}\nx`);
same('page text, a longer fence round a fence', page(el(`${F}\na\n${F}`, pre(`${F}\na\n${F}`)), null), `\`${F}\n${F}\na\n${F}\n\`${F}`);

/* a code editor shows a label and line numbers: the renderer's token holds the source */
const drawn = { ...pre('json\n1\n2\n{\n}'), __reactFiber$x: { memoizedProps: {}, return: { memoizedProps: { token: { type: 'code', lang: 'json', text: '{\n}' } } } } };
same('page text, a code block drawn by an editor', page(el('a\njson\n1\n2\n{\n}\nb', drawn), null), `a\n${F}json\n{\n}\n${F}\nb`);

/* what the model is told about the tools, and how much of a growing reply may be sent on */
same('example call', JSON.stringify(exampleCall([tools[1]])), '{"name":"add","arguments":{"a":1,"b":1}}');
same('preamble lists the tools', ['- read_file:', '- add:', '- now:'].every(n => toolPreamble(tools).includes(n)), true);
same('preamble bans the site sandbox', /never run this website's sandbox, code interpreter or file search/.test(toolPreamble(tools)), true);
same('reminder bans the site sandbox', TOOL_REMINDER().includes('sandbox'), true);
same('reminder', TOOL_REMINDER('xml').includes('<tool_call>'), true);
same('hold, plain text', holdIndex('hello'), 5);
same('hold, before a call', holdIndex('ok\n\n{"name":'), 2);
same('hold, half a fence', holdIndex('ok ``'), 3);

console.log(fail ? `${fail} failed` : 'all passed');
