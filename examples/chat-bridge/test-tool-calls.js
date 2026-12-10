import { extractCalls } from './tool-calls.js';

const tools = [
  { type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: {}, offset: {} }, required: ['path'] } } },
<<<<<<< HEAD
  { type: 'function', function: { name: 'add', parameters: { type: 'object', properties: { a: {}, b: {} }, required: ['a', 'b'] } } },
=======
  { type: 'function', function: { name: 'add', parameters: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] } } },
>>>>>>> 2581c81e63429d416a3f9bee58526ea277f21cc0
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
<<<<<<< HEAD
=======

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
>>>>>>> 2581c81e63429d416a3f9bee58526ea277f21cc0
console.log(fail ? `${fail} failed` : 'all passed');
