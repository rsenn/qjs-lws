/* test-http-log.js: qjsm test-http-log.js */
import fs from 'fs';
import process from 'process';
import { serve } from '../../lib/serve.js';
import { fetch } from '../../lib/fetch.js';
import { setLog } from './log.js';
import { httpLogged, logChunk, bodyLines } from './http-log.js';

await 0; /* qjsm ends silently with status 0 on a throw before the first await */

const file = `test-http-log.${Date.now()}.log`;
let failed = 0;

function check(name, ok) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
  if(!ok) failed++;
}

async function main() {
  setLog({ file });

  const server = serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: httpLogged(async req => new Response(JSON.stringify({ got: (await req.json()).say }), { headers: { 'content-type': 'application/json' } })),
  });
  const r = await fetch(`http://127.0.0.1:${server.port}/v1/x?a=1`, { method: 'POST', headers: { authorization: 'Bearer topsecret' }, body: JSON.stringify({ say: 'two\nlines' }) });
  const reply = await r.json(),
    text = fs.readFileSync(file, 'utf8');

  check('the handler still gets the body', reply.got == 'two\nlines');
  check('request line', /http #1 > POST \/v1\/x\?a=1 \d+B\n/.test(text));
  check('request body pretty-printed', text.includes('\n      "say": "two\\nlines"'));
  check('response line', /http #1 < 200 \d+ms\n {4}\{\n {6}"got"/.test(text));
  check('authorization not written', !text.includes('topsecret'));

  const chat = bodyLines(JSON.stringify({ model: 'qwen', messages: [{ role: 'user', content: 'one\ntwo "q"' }] }));
  check('messages as text', chat.join('\n') == 'model: qwen\n[user]\n| one\n| two "q"');

  const sse = o => `data: ${JSON.stringify(o)}\n\n`;
  logChunk(2, sse({ choices: [{ delta: { role: 'assistant', content: '' } }] }));
  logChunk(2, sse({ choices: [{ delta: { content: 'a\nb' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n');
  const tail = fs.readFileSync(file, 'utf8').slice(text.length);
  check('chunk as text, the empty one skipped', /^\S+ http #2 ~\n {4}\| a\n {4}\| b\n {4}finish: stop\n {4}data: \[DONE\]\n$/.test(tail));

  fs.unlinkSync(file);
  process.exit(failed ? 1 : 0);
}

main().catch(e => {
  console.log(`FAIL ${e.message}`);
  process.exit(1);
});
