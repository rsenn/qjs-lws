/** tests of images-api.js through serve(), with the page faked: no browser, nothing sent */
import { BadRequest, alphaBox, chatParams, imageApi, imageParams } from './images-api.js';
import { imageType } from './images.js';
import { findRecord, keep, loadEntry, readBytes } from './image-store.js';
import { Logins } from './logins.js';
import { toBase64 } from './attachments.js';
import { BridgeError, SiteRefusal, json } from './errors.js';
import { httpLogged } from './http-log.js';
import { setLog } from './log.js';
import { fetch } from '../../lib/fetch.js';
import { serve } from '../../lib/serve.js';
import { exit, getenv, open } from 'std';
import { mkdir, readdir, remove } from 'os';

await 0; /* qjsm ends silently with status 0 on a throw before the first await */

let failed = 0;
const check = (name, ok) => ok || (failed++, console.log('FAIL', name));
const throws = (f, code) => {
  try {
    f();
  } catch(e) {
    return e instanceof BadRequest && (!code || e.code == code);
  }
  return false;
};

/* a "picture": the PNG magic and a tag, only the magic is looked at */
const png = tag => Uint8Array.from('\x89PNG\r\n\x1a\n' + tag, c => c.charCodeAt(0)).buffer;
const url = tag => 'data:image/png;base64,' + toBase64(png(tag));
const image = tag => ({ mime: 'image/png', b64: toBase64(png(tag)) });
const put = (path, data) => {
  const f = open(path, 'wb');
  if(typeof data == 'string') f.puts(data);
  else f.write(data, 0, data.byteLength);
  f.close();
};

/* pure parts */
const alpha = new Uint8Array(4 * 4 * 4).fill(255);
check('no hole', alphaBox(alpha, 4, 4) === null);
for(const [x, y] of [[1, 2], [2, 3]]) alpha[(y * 4 + x) * 4 + 3] = 0;
check('hole box', alphaBox(alpha, 4, 4).join() == '0.25,0.5,0.5,0.5');
check('type', imageType(png('a')).ext == '.png' && imageType(Uint8Array.from([1, 2, 3, 4]).buffer) === null);
check('generations', imageParams('generations', { prompt: ' p ' }).format == 'b64_json');
check('edits', imageParams('edits', { prompt: 'p', images: [image('a'), image('b')] }).refs.length == 1);
check('other model', throws(() => imageParams('generations', { prompt: 'p', model: 'dall-e-3' }), 'model_not_found'));
for(const [name, kind, fields] of [['no prompt', 'generations', {}], ['two', 'generations', { prompt: 'p', n: 2 }], ['mask', 'generations', { prompt: 'p', mask: image('m') }], ['no image', 'edits', { prompt: 'p' }], ['not a picture', 'edits', { prompt: 'p', images: [{ mime: 'image/png', b64: btoa('text') }] }], ['format', 'generations', { prompt: 'p', response_format: 'x' }]])
  check(name, throws(() => imageParams(kind, fields)));
const said = chatParams([{ role: 'user', content: 'a' }, { role: 'assistant', content: '![image](http://h/v1/images/files/img-1-1.png)' }, { role: 'user', content: [{ type: 'text', text: 'bluer' }] }]);
check('chat', said.prompt == 'bluer' && said.previous == 'img-1-1.png');

/* two logins: an edit goes to the one that made the image, or takes the picture into a new chat */
async function logins() {
  const l = new Logins({ data: {}, save() {} }, { sites: { gemini: {} }, profiles: ['/a', '/b'] });
  const browser = () => ({ profile: l.profile('gemini') ?? '/a', status: () => null });
  const bridge = { logins: l, browser, browsers: [{ profile: '/a' }, { profile: '/b' }], retire: async () => {}, uncool() {}, cool() {}, tabs: async () => [], siteOf: () => null, fresh: async () => ({ waitInput: async () => {}, cdp: {} }) };
  const made = [];
  const answer = (base, address) => {
    const file = picture(base);
    keep({ site: 'gemini', url: address, sidecar: null, file }, dir);
    return { file, url: address };
  };
  const two = imageApi(bridge, {}, {
    dir,
    quota: { read: async () => null, job() {} },
    open: async () => ({ chat: { cdp: {} }, close: async () => {} }),
    make: async (chat, { base, refs, from }) => (made.push({ cmd: 'make', at: browser().profile, refs: refs.length, from }), answer(base, `http://chat/two-${++serial}`)),
    revise: async (chat, { base, record }) => (made.push({ cmd: 'revise', at: browser().profile }), answer(base, record.url)),
  });
  const ask = async (path, body) => {
    const req = { url: 'http://x/v1' + path, method: 'POST', headers: { get: () => 'application/json' }, json: async () => body };
    const res = await two.route(req, path);
    return { status: res.status, body: await res.json() };
  };
  const first = (await ask('/images/generations', { prompt: 'p' })).body.data[0];
  const owner = loadEntry(first.id, dir).login;
  check('the login is kept', owner && l.profileOf('gemini', owner) == '/a');
  await l.move('gemini', '/b', bridge);
  await ask('/images/edits', { prompt: 'e', image_id: first.id });
  check('edit goes back to its login', made.at(-1).cmd == 'revise' && made.at(-1).at == '/a');
  l.refused('gemini', new SiteRefusal('rate_limit', 'daily limit', 3600), owner);
  await ask('/images/edits', { prompt: 'e', image_id: first.id });
  const other = made.at(-1);
  check('used up login: a new chat with the picture', other.cmd == 'make' && other.at == '/b' && other.refs == 1 && other.from.image == first.id && other.from.version == 2);
  const r = await ask('/images/edits', { prompt: 'e', image_id: first.id, region: '0,0,1,1' });
  check('a region needs its chat', r.status == 400 && r.body.error.code == 'image_other_login');
}

/* the routes */
const dir = `${getenv('TMPDIR') ?? '/tmp'}/images-api-test-${Date.now()}`;
mkdir(dir);
const calls = [];
let serial = 0,
  refuse = null,
  lost = false,
  shown = '';
const picture = base => {
  const file = `${base}.png`;
  put(file, png(`made ${++serial}`));
  return file;
};
const api = imageApi(null, {}, {
  dir,
  read: async () => (calls.push({ cmd: 'read' }), [{ page_id: 'aaaa1111-x', label: 'Port', focus: [0.3, 0.5, 0.2, 0.3], point: [0.4, 0.6], thumbnail: btoa('thumb') }]),
  select: async (chat, o) => calls.push({ cmd: 'select', label: o.label }),
  open: async () => ({ chat: { waitInput: async () => {}, cdp: { closed: false, send: async (m, p) => (m == 'Page.navigate' && (shown = p.url), {}), eval: async e => (e.includes('image-button') ? { href: shown, picture: true } : e.includes('convertToBlob') ? { b64: btoa(String.fromCharCode(...new Uint8Array(png(`composite ${serial}`)))), changed_outside: 0.25, scaled: false } : [0, 0, 0.5, 0.5]) } }, close: async () => {} }),
  make: async (chat, { base, prompt, refs }) => {
    calls.push({ cmd: 'make', prompt, refs: refs.length });
    if(refuse) throw refuse;
    const file = picture(base);
    put(base + '.json', JSON.stringify({ url: `http://chat/${serial}`, versions: [{ file }] }));
    keep({ site: 'gemini', url: `http://chat/${serial}`, sidecar: base + '.json', file, prompt }, dir);
    return { file, url: `http://chat/${serial}` };
  },
  revise: async (chat, { path, record, base, prompt, region, refs, select, object }) => {
    if(select) await select(chat);
    if(lost) throw new BridgeError('chat_not_found', 'gone');
    calls.push({ cmd: 'revise', prompt, region, object: object?.id, refs: refs.length, url: record.url });
    const file = picture(base);
    record.versions.push({ file });
    put(path, JSON.stringify(record));
    keep({ site: 'gemini', url: record.url, sidecar: path, file, prompt, region }, dir);
    return { file, url: record.url };
  },
});

/* `logged` as the argument: behind the request log, as serve runs it */
const logged = handler => (scriptArgs[1] == 'logged' ? (setLog({ file: dir + '.log' }), httpLogged(handler)) : handler);

(async () => {
  const server = serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: logged(async req => {
      const path = new URL(req.url).pathname.replace(/^\/v1/, '');
      return (await api.route(req, path)) ?? json({ passed: await req.text() });
    }),
  });
  const base = `http://127.0.0.1:${server.port}/v1`;
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const last = () => calls.at(-1);

  let r = await post('/images/generations', { prompt: 'a cat', image: url('style') });
  const made = (await r.json()).data[0].b64_json;
  check('generate', r.status == 200 && last().cmd == 'make' && last().refs == 1 && atob(made).endsWith('made 1'));
  check('known again', findRecord(png('made 1'), dir)?.record.url == 'http://chat/1');

  r = await post('/images/edits', { prompt: 'bluer', image: ['data:image/png;base64,' + made, url('style')], response_format: 'url' });
  const link = (await r.json()).data[0].url;
  check('edit in its chat', last().cmd == 'revise' && last().url == 'http://chat/1' && last().refs == 1 && last().region === null);
  const file = await fetch(link);
  check('file served', file.headers.get('content-type') == 'image/png' && new Uint8Array(await file.arrayBuffer()).join() == new Uint8Array(png('made 2')).join());
  check('no such file', (await fetch(`${base}/images/files/owned`)).status == 404);

  /* built by hand: fetch() does not encode a FormData (BUGS body-formdata-not-encoded) */
  const bytes = t => [...t].map(c => c.charCodeAt(0));
  const part = (name, file, data) => bytes(`--XX\r\nContent-Disposition: form-data; name="${name}"${file ? `; filename="${file}"\r\nContent-Type: image/png` : ''}\r\n\r\n${data}\r\n`);
  const text = tag => String.fromCharCode(...new Uint8Array(png(tag)));
  const form = Uint8Array.from([...part('prompt', null, 'part only'), ...part('image', 'a.png', text('made 2')), ...part('mask', 'm.png', text('mask')), ...bytes('--XX--\r\n')]);
  r = await fetch(base + '/images/edits', { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=XX' }, body: form });
  await r.text();
  check('multipart mask edit', r.status == 200 && last().cmd == 'revise' && last().region.join() == '0,0,0.5,0.5');

  r = await post('/images/edits', { prompt: 'x', image: url('foreign'), response_format: 'url' });
  await r.text();
  check('foreign image attached', last().cmd == 'make' && last().refs == 1);
  r = await post('/images/edits', { prompt: 'x', image: url('foreign'), mask: url('mask') });
  check('foreign mask refused', r.status == 400 && (await r.json()).error.code == 'mask_not_supported');

  const history = [{ role: 'user', content: 'a dog' }];
  r = await post('/chat/completions', { model: 'gemini-image', messages: history });
  const reply = (await r.json()).choices[0].message;
  check('chat image', reply.content.startsWith('![image](' + base + '/images/files/img-') && last().cmd == 'make');

  r = await post('/chat/completions', { model: 'gemini-image', stream: true, messages: [...history, reply, { role: 'user', content: [{ type: 'text', text: 'redder' }, { type: 'image_url', image_url: { url: url('style') } }] }] });
  const stream = await r.text();
  check('chat follow up edits', last().cmd == 'revise' && last().prompt == 'redder' && last().refs == 1);
  check('stream', stream.includes('![image](') && stream.trim().endsWith('data: [DONE]'));

  r = await post('/chat/completions', { model: 'gemini', messages: history });
  check('other models pass, body unread', JSON.parse((await r.json()).passed).model == 'gemini');

  /* surgical edits: the image is named, not sent */
  r = await post('/images/generations', { prompt: 'a fox' });
  const fox = (await r.json()).data[0];
  check('answer names the image', /^\d+$/.test(fox.id) && fox.version == 1);
  r = await post('/images/edits', { prompt: 'red tail', image_id: fox.id, region: '0,0,0.5,0.5', composite: true });
  const surgical = (await r.json()).data[0];
  check('region by numbers', r.status == 200 && last().region.join() == '0,0,0.5,0.5' && surgical.version == 2);
  check('composite answered', atob(surgical.b64_json).includes('composite') && surgical.composite.changed_outside == 0.25);
  r = await fetch(`${base}/images/${fox.id}/versions/2`);
  const two = await r.json();
  check('composite recorded', r.status == 200 && two.composite.file.endsWith('?composite=1'));
  r = await fetch(two.composite.file);
  check('composite served', r.status == 200 && new TextDecoder().decode(await r.arrayBuffer()).includes('composite'));
  r = await post('/images/edits', { prompt: 'x', image_id: fox.id, version: 1, region: '0,0,1,1' });
  check('old version has no region edit', r.status == 400 && (await r.json()).error.code == 'version_not_editable');
  r = await post('/images/edits', { prompt: 'x', image_id: fox.id, version: 1 });
  await r.text();
  check('old version branches', last().cmd == 'make' && last().refs == 1);
  r = await post('/images/edits', { prompt: 'x', image_id: 'nothing' });
  check('unknown image', r.status == 400 && (await r.json()).error.code == 'image_not_found');
  r = await post('/images/edits', { prompt: 'x', image_id: fox.id, composite: true });
  check('composite needs a region', r.status == 400);
  r = await fetch(`${base}/images`);
  check('list route', (await r.json()).data.length >= 2);

  /* objects of the newest version, read once and kept; the chat is opened through goTo, which the fake page takes */
  const item = (await (await fetch(`${base}/images`)).json()).data[0];
  const at = `/images/${item.id}/versions/${item.versions}/objects`;
  r = await fetch(base + at);
  let objects = await r.json();
  check('objects route', r.status == 200 && objects.data[0].id == 'aaaa1111' && objects.data[0].point[0] == 0.4 && objects.data[0].thumbnail.endsWith(`${at}/aaaa1111/thumbnail`));
  r = await fetch(objects.data[0].thumbnail);
  check('thumbnail', r.status == 200 && new TextDecoder().decode(await r.arrayBuffer()) == 'thumb');
  const reads = calls.filter(c => c.cmd == 'read').length;
  await (await fetch(base + at)).json();
  check('objects are kept', calls.filter(c => c.cmd == 'read').length == reads);
  r = await post('/images/edits', { prompt: 'rust it', image_id: item.id, object: 'aaaa1111' });
  await r.text();
  check('edit an object', r.status == 200 && last().cmd == 'revise' && last().object == 'aaaa1111' && last().region.join() == '0.3,0.5,0.2,0.3' && calls.at(-2).cmd == 'select');
  r = await post('/images/edits', { prompt: 'x', image_id: item.id, object: 'nope' });
  check('unknown object', r.status == 400 && (await r.json()).error.code == 'object_not_found');
  r = await post('/images/edits', { prompt: 'x', image_id: item.id, object: 'aaaa1111', region: '0,0,1,1' });
  check('object or region', r.status == 400);

  /* the chat is not there any more: the stored picture goes into a new one */
  lost = true;
  r = await post('/images/edits', { prompt: 'again', image_id: item.id });
  await r.text();
  check('lost chat', r.status == 200 && last().cmd == 'make' && last().refs == 1);
  r = await post('/images/edits', { prompt: 'x', image_id: item.id, region: '0,0,1,1' });
  check('lost chat, region', r.status == 404 && (await r.json()).error.code == 'chat_not_found');
  lost = false;

  refuse = new SiteRefusal('rate_limit', 'daily limit', 3600);
  r = await post('/images/generations', { prompt: 'x' });
  check('quota', r.status == 429 && r.headers.get('retry-after') == '3600' && (await r.json()).error.code == 'rate_limit_exceeded');

  await logins();

  check('models', api.models[0].id == 'gemini-image' && imageApi(null, undefined, { dir }).models.length == 0);
})()
  .catch(e => check(`${e.message}\n${e.stack}`, false))
  .finally(() => {
    for(const n of readdir(dir)[0]) if(n[0] != '.') remove(`${dir}/${n}`);
    remove(dir);
    remove(dir + '.log');
    console.log(failed ? `${failed} failed` : 'ok');
    exit(failed ? 1 : 0);
  });
