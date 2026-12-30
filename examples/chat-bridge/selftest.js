/**
 * selftest: round-trips real prompts through a running chat-bridge, one site at a time, and reports per site and
 * stage what works (see doc/SPEC.md, "Selftest"). Every stage costs messages of the site's quota.
 *
 *   qjsm selftest.js [--port 8089] [--stages chat,tools,image,audio,file] [--formats json,xml] [--force]
 *                    [--allow-paid] [--timeout 150] [--audio FILE --audio-word WORD] [site...]
 */
import { fetch } from '../../lib/fetch.js';
import { exit, open, popen, getenv } from 'std';

const o = { port: 8089, stages: 'chat,tools,image,audio,file', formats: 'json,xml', timeout: 150, force: false, allowPaid: false, audio: null, audioWord: null, sites: [] };
for(let i = 1; i < scriptArgs.length; i++) {
  const a = scriptArgs[i];
  if(a == '--force') o.force = true;
  else if(a == '--allow-paid') o.allowPaid = true;
  else if(a == '--audio-word') o.audioWord = scriptArgs[++i];
  else if(/^--(port|stages|formats|timeout|audio)$/.test(a)) o[a.slice(2)] = scriptArgs[++i];
  else o.sites.push(a);
}
const base = `http://127.0.0.1:${o.port}/v1`;
const stages = new Set(o.stages.split(','));
const formats = o.formats.split(',');
const rnd = () => Math.floor(1000 + Math.random() * 9000);

/* a solid green 96x96 PNG */
const GREEN = 'iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAIAAABt+uBvAAAAi0lEQVR42u3QMQ0AAAjAsPlXhTQccHI1qYLWxEWBIEGCBAkSJEgQggQJEiRIkCBBCBIkSJAgQYIEoUCQIEGCBAkSJAhBggQJEiRIkCAECRIkSJAgQYIQJEiQIEGCBAkShCBBggQJEiRIEIIECRIkSJAgQQgSJEiQIEGCBAlCkCBBggQJEiQIQYIE/VkrWgGWWhBKRQAAAABJRU5ErkJggg==';

const toBase64 = buf => {
  const a = new Uint8Array(buf);
  let s = '';
  for(let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000));
  return btoa(s);
};

/* the speech of a word as a wav file (espeak-ng, espeak, flite), null if the machine has no synthesizer */
function speech(word) {
  const out = `${getenv('TMPDIR') ?? '/tmp'}/chat-bridge-selftest-${word}.wav`;
  for(const cmd of [`espeak-ng -w ${out} ${word}`, `espeak -w ${out} ${word}`, `flite -t ${word} -o ${out}`]) {
    const p = popen(`${cmd} >/dev/null 2>&1`, 'r');
    const rc = p?.close();
    if(rc === 0) return out;
  }
  return null;
}

function readFile(path) {
  const f = open(path, 'rb');
  if(!f) throw new Error(`cannot read ${path}`);
  f.seek(0, std_SEEK_END);
  const n = f.tell();
  f.seek(0, 0);
  const buf = new ArrayBuffer(n);
  f.read(buf, 0, n);
  f.close();
  return buf;
}
const std_SEEK_END = 2;

async function ask(site, messages, extra = {}, headers = {}) {
  const t0 = Date.now();
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-chat-bridge-timeout': String(o.timeout), ...(o.force ? { 'x-chat-bridge-force': '1' } : {}), ...headers },
    body: JSON.stringify({ model: site, messages, ...extra }),
  });
  const j = await res.json().catch(() => ({}));
  const m = j.choices?.[0]?.message;
  return { status: res.status, ms: Date.now() - t0, message: m, text: m?.content ?? '', calls: m?.tool_calls ?? [], finish: j.choices?.[0]?.finish_reason, ctx: res.headers.get('x-chat-bridge-context'), error: j.error?.message ?? j.error?.code };
}

const chatsOf = async site => {
  const j = await (await fetch(`${base}/chats`)).json().catch(() => ({ data: [] }));
  return (j.data ?? []).filter(c => c.site == site).length;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clip = s => String(s ?? '').replace(/\s+/g, ' ').slice(0, 90);
const need = (cond, msg) => {
  if(!cond) throw new Error(msg);
};
const fail = r => need(r.status == 200, `${r.status} ${clip(r.error)}`);

/* stage bodies: each returns a detail string and throws when the stage failed */
const STAGE = {
  async chat(site) {
    const word = `quartz${rnd()}`;
    const before = await chatsOf(site);
    const u1 = { role: 'user', content: `Remember this code word: ${word}. Reply with just: ok` };
    const r1 = await ask(site, [u1]);
    fail(r1);
    const r2 = await ask(site, [u1, { role: 'assistant', content: r1.text }, { role: 'user', content: 'What was the code word I told you? Reply with just the word.' }]);
    fail(r2);
    await sleep(500);
    const made = (await chatsOf(site)) - before;
    need(r2.ctx == 'continued', `the second turn was ${r2.ctx}, not continued in the same chat (${made} new chats)`);
    need(made <= 1, `${made} new chats for one conversation`);
    need(r2.text.includes(word), `the chat forgot the word: ${clip(r2.text)}`);
    return `same chat, ${made} new chat`;
  },

  /* the result of a stage per format is its own line: { format, ok, detail } */
  async tools(site) {
    const tools = [{ type: 'function', function: { name: 'get_secret_number', description: 'Returns the secret number of a person by name.', parameters: { type: 'object', properties: { name: { type: 'string', description: 'the person' } }, required: ['name'] } } }];
    const rows = [];
    for(const format of formats) {
      const nm = `Tester${rnd()}`, n = rnd(), t0 = Date.now();
      try {
        const u = { role: 'user', content: `Use the tool get_secret_number for the name "${nm}", then tell me the number it returned.` };
        const r1 = await ask(site, [u], { tools }, { 'x-chat-bridge-tool-format': format });
        fail(r1);
        need(r1.calls.length > 0, `no tool call, the reply was: ${clip(r1.text)}`);
        const c = r1.calls[0];
        need(c.function.name == 'get_secret_number' && JSON.parse(c.function.arguments).name == nm, `wrong call ${clip(JSON.stringify(c.function))}`);
        const r2 = await ask(site, [u, r1.message, { role: 'tool', tool_call_id: c.id, content: String(n) }], { tools }, { 'x-chat-bridge-tool-format': format });
        fail(r2);
        need(r2.text.includes(String(n)), `the result did not come back: ${clip(r2.text)}`);
        rows.push({ format, ok: true, detail: 'call and result round', ms: Date.now() - t0 });
      } catch(e) {
        rows.push({ format, ok: false, detail: e.message, ms: Date.now() - t0 });
      }
    }
    return rows;
  },

  async image(site) {
    const r = await ask(site, [{ role: 'user', content: [{ type: 'text', text: 'What colour is the whole of this image? Answer with one word.' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${GREEN}` } }] }]);
    fail(r);
    need(/green/i.test(r.text), `uploaded, but not understood: ${clip(r.text)}`);
    return 'uploaded and understood';
  },

  async file(site) {
    const word = `granite${rnd()}`;
    const file_data = `data:text/plain;base64,${btoa(`The code word is ${word}.\n`)}`;
    const r = await ask(site, [{ role: 'user', content: [{ type: 'text', text: 'What is the code word in the attached file? Answer with just the word.' }, { type: 'file', file: { filename: 'code-word.txt', file_data } }] }]);
    fail(r);
    need(r.text.includes(word), `uploaded, but not understood: ${clip(r.text)}`);
    return 'uploaded and understood';
  },

  async audio(site) {
    const word = o.audioWord ?? `banana${rnd()}`.replace(/\d+/, '');
    const wav = o.audio ?? speech(word);
    if(!wav) return { skip: 'no espeak-ng, espeak or flite (or give --audio FILE --audio-word WORD)' };
    const data = toBase64(readFile(wav));
    const r = await ask(site, [{ role: 'user', content: [{ type: 'text', text: 'Repeat the word that is spoken in the attached audio. Answer with just the word.' }, { type: 'input_audio', input_audio: { data, format: /\.mp3$/.test(wav) ? 'mp3' : 'wav' } }] }]);
    fail(r);
    need(r.text.toLowerCase().includes(word.toLowerCase()), `uploaded, but not understood: ${clip(r.text)}`);
    return 'uploaded and understood';
  },
};

const results = []; /* { site, stage, ok, skip, detail, ms } */
const line = r => console.log(`${r.skip ? 'skip' : r.ok ? 'ok  ' : 'FAIL'}  ${r.site.padEnd(11)} ${r.stage.padEnd(11)} ${String(r.ms ?? 0).padStart(6)} ms  ${r.skip ?? r.detail}`);
const add = r => {
  results.push(r);
  line(r);
};

const models = await fetch(`${base}/models`).then(r => r.json(), () => null);
if(!models) {
  console.log(`no chat-bridge serving on port ${o.port} (--port); start one with: chat-bridge.js serve`);
  exit(2);
}
const known = (models.data ?? []).filter(m => m.id != 'auto' && !m.id.includes('/') && !m.id.startsWith('auto:'));
const sites = o.sites.length ? o.sites.map(id => known.find(m => m.id == id) ?? { id, unknown: true }) : known;

for(const m of sites) {
  const site = m.id, cap = m.capabilities ?? {};
  if(m.unknown) {
    add({ site, stage: '-', skip: 'unknown site' });
    continue;
  }
  if(m.billing == 'metered' && !o.allowPaid) {
    add({ site, stage: '-', skip: 'pay-as-you-go, give --allow-paid' });
    continue;
  }
  if(m.available === false) {
    add({ site, stage: '-', skip: `not available now (${m.execution_status})` });
    continue;
  }
  for(const stage of ['chat', 'tools', 'image', 'audio', 'file']) {
    if(!stages.has(stage)) continue;
    if(!o.force && ((stage == 'tools' && cap.tools === false) || (['image', 'audio', 'file'].includes(stage) && !cap[{ image: 'vision', audio: 'audio', file: 'files' }[stage]]))) {
      add({ site, stage, skip: `capabilities say ${{ tools: 'tools', image: 'vision', audio: 'audio', file: 'files' }[stage]}: false (--force tries anyway)` });
      continue;
    }
    const t0 = Date.now();
    try {
      const r = await STAGE[stage](site);
      const ms = Date.now() - t0;
      if(Array.isArray(r)) for(const x of r) add({ site, stage: `tools/${x.format}`, ok: x.ok, detail: x.detail, ms: x.ms, format: x.format });
      else if(r.skip) add({ site, stage, skip: r.skip });
      else add({ site, stage, ok: true, detail: r, ms });
    } catch(e) {
      add({ site, stage, ok: false, detail: e.message, ms: Date.now() - t0 });
    }
  }
}

/* what the site entry should say, from what passed */
console.log('\nsuggested site entries (nothing is written):');
for(const m of sites) {
  const mine = results.filter(r => r.site == m.id && !r.skip);
  if(!mine.length) continue;
  const tool = mine.filter(r => r.stage.startsWith('tools/'));
  const okTool = tool.filter(r => r.ok).map(r => r.format);
  const parts = [];
  if(tool.length) parts.push(`toolFormat: '${okTool.includes('json') || !okTool.length ? 'json' : 'xml'}'`);
  const caps = [];
  if(tool.length) caps.push(`tools: ${okTool.length > 0}`);
  const img = mine.find(r => r.stage == 'image');
  if(img) caps.push(`vision: ${!!img.ok}`);
  for(const [stage, key] of [['audio', 'audio'], ['file', 'files']]) {
    const r = mine.find(x => x.stage == stage);
    if(r) caps.push(`${key}: ${!!r.ok}`);
  }
  if(caps.length) parts.push(`capabilities: { ${caps.join(', ')} }`);
  const aud = mine.find(r => r.stage == 'audio');
  console.log(`  ${m.id}: { ${parts.join(', ')} }${aud ? `   // audio ${aud.ok ? 'works' : 'does not work'}` : ''}${tool.length && !okTool.length ? '   // no tool format worked' : ''}`);
}

const failed = results.filter(r => r.ok === false).length;
console.log(failed ? `\n${failed} failed` : '\nall stages that ran passed');
exit(failed ? 1 : 0);
