/** tests of the journal, the queries and the compositing: a mock gemini page drives the real image commands */
import { exit, getenv, open, setenv } from 'std';
import { mkdir } from 'os';
import { blend } from './image-composite.js';
import { imageSize, operations, sha256 } from './image-journal.js';
import { queryRoute, versionsOf } from './image-query.js';
import { makeImage, readRecord, reviseImage } from './images.js';
import { imageDir } from './image-store.js';
import { SiteRefusal } from './errors.js';

await 0; /* qjsm ends silently with status 0 on a throw before the first await */

let failed = 0;
const check = (name, ok) => ok || (failed++, console.log('FAIL', name));

const dir = `${getenv('TMPDIR') ?? '/tmp'}/image-journal-test-${Date.now()}`;
mkdir(dir);
setenv('XDG_DATA_HOME', `${dir}/data`);

const u8 = a => Uint8Array.from(a).buffer;
const chars = s => [...s].map(c => c.charCodeAt(0));
const be32 = n => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255];
const png = (w, h, tag = '') => u8([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, ...chars('IHDR'), ...be32(w), ...be32(h), ...chars(tag)]);
check('png size', imageSize(png(640, 480)).height == 480);
check('jpeg size', imageSize(u8([255, 216, 255, 224, 0, 4, 0, 0, 255, 194, 0, 11, 8, 1, 0, 2, 0, 3, 0, 0])).width == 512);
check('webp size', imageSize(u8([...chars('RIFF'), 0, 0, 0, 0, ...chars('WEBPVP8X'), 10, 0, 0, 0, 0, 0, 0, 0, 99, 0, 0, 49, 0, 0])).width == 100);
check('no size', imageSize(u8(chars('text'))) === null);
check('sha256', sha256(u8(chars('abc'))).startsWith('ba7816bf'));

/* 4x1 pixels, the left half is the region. Outside: one pixel changed strongly, one by noise */
const base = new Uint8ClampedArray([0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]),
  over = new Uint8ClampedArray([9, 9, 9, 255, 90, 90, 90, 255, 200, 0, 0, 255, 10, 10, 10, 255]);
const mixed = blend(base, over, 4, 1, [0, 0, 0.5, 1]);
check('blend', mixed.data.join() == '9,9,9,255,90,90,90,255,0,0,0,255,0,0,0,255' && mixed.changed_outside == 0.5);

/* the parts of the page the image commands use. `fail` is thrown by the next limit check */
const URL_ = 'https://gemini.google.com/app/feed01';
const mock = { fail: null, shown: 1, downloads: '', typed: '' };
const chat = {
  site: { input: 'textarea' },
  waitInput: async () => {},
  hasDraft: async () => false,
  attach: async () => {},
  inputText: async () => mock.typed,
  clearInput: async () => {},
  limitNotice: async () => mock.fail,
  cdp: {
    async send(method, p) {
      if(method == 'Input.insertText') mock.typed = p.text;
      if(p?.downloadPath) mock.downloads = p.downloadPath;
      if(method == 'DOM.getDocument') return { root: { nodeId: 1 } };
      if(method == 'DOM.querySelector') return { nodeId: 2 };
      if(method == 'DOM.getContentQuads') return { quads: [[0, 0, 1000, 0, 1000, 500, 0, 500]] };
    },
    async eval(e) {
      if(e == 'location.href') return URL_;
      if(e.includes('picture: !!')) return { href: URL_, picture: true };
      if(e.includes('message-content')) return { replies: 1, text: '', images: [{}] };
      if(e.includes('name=redo]')) return false;
      if(e.startsWith('[...document.querySelectorAll(\'mat-dialog-container img.generated-image')) return `picture ${mock.shown}`;
      if(e.endsWith('.value')) return mock.typed;
      if(e.includes('offsetWidth')) return [1000, 500];
      if(e.includes('arrow_upward') && e.endsWith('.click()')) return void mock.shown++;
      if(e.includes('name=download]') && e.endsWith('.click()')) {
        const f = open(`${mock.downloads}/Gemini.png`, 'wb'),
          buf = png(8, 4, `shown ${mock.shown}`);
        f.write(buf, 0, buf.byteLength);
        f.close();
        return;
      }
      return true;
    },
  },
};

(async () => {
  const made = await makeImage(chat, { base: `${dir}/dash`, prompt: 'a dash', refs: [{ name: 'style.png', mime: 'image/png', b64: btoa('s') }], timeout: 10 });
  check('made', made.url == URL_);
  await reviseImage(chat, { ...readRecord(`${dir}/dash`), base: `${dir}/dash`, prompt: 'redder', region: [0.5, 0, 0.5, 0.5], timeout: 10 });
  let ops = operations();
  check('generate journalled', ops[0].op == 'generate' && ops[0].status == 'done' && ops[0].version == 1 && ops[0].image == 'feed01' && ops[0].refs.length == 1);
  check('edit journalled', ops[1].op == 'region-edit' && ops[1].status == 'done' && ops[1].parent == 1 && ops[1].lassoed.x == 500 && ops[1].lassoed.width == 500);
  const v = versionsOf('feed01');
  check('versions', v.length == 2 && v[1].parent == 1 && v[1].op == 'region-edit' && v[1].width == 8 && v[1].sha256.length == 64 && v[1].operation == ops[1].id);

  mock.fail = new SiteRefusal('rate_limit', 'daily limit', 60);
  await reviseImage(chat, { ...readRecord(`${dir}/dash`), base: `${dir}/dash`, prompt: 'bluer', timeout: 10 }).catch(() => {});
  chat.waitInput = async () => {
    throw new Error('page gone');
  };
  await makeImage(chat, { base: `${dir}/two`, prompt: 'lost prompt', timeout: 10 }).catch(() => {});
  ops = operations();
  check('refusal keeps the prompt', ops[2].status == 'failed' && ops[2].prompt == 'bluer' && ops[2].code == 'rate_limit' && !!ops[2].finished);
  check('failure without a chat', ops[3].status == 'failed' && ops[3].image === null && ops[3].prompt == 'lost prompt' && ops[3].error == 'page gone');

  const get = async path => {
    const r = queryRoute({ url: `http://h/v1${path}`, method: 'GET' }, path.split('?')[0]);
    return r && { status: r.status, type: r.headers.get('content-type'), body: r.headers.get('content-type').includes('json') ? await r.json() : await r.arrayBuffer() };
  };
  check('list', (await get('/images')).body.data[0].versions == 2);
  check('by prompt', (await get('/images?q=REDDER')).body.data.length == 1 && (await get('/images?q=nothing')).body.data.length == 0);
  check('by date', (await get('/images?since=2999-01-01')).body.data.length == 0);
  const one = (await get('/images/feed01')).body;
  check('one image', one.versions[1].file == 'http://h/v1/images/feed01/versions/2/file' && one.operations.length == 3);
  check('version', (await get('/images/feed01/versions/2')).body.prompt == 'redder');
  check('file', (await get('/images/feed01/versions/1/file')).type == 'image/png');
  check('ref', new Uint8Array((await get('/images/feed01/versions/1/refs/1')).body)[0] == 115);
  check('failed operations', (await get('/images/operations?status=failed')).body.data.length == 2);
  for(const path of ['/images/none', '/images/feed01/versions/9', '/images/feed01/versions/1/refs/2', '/images/feed01/versions/1/file?composite=1']) check(`404 ${path}`, (await get(path)).status == 404);
  check('not a query', (await get('/images/files/x.png')) === null);
  check('store', imageDir().startsWith(dir));

  console.log(failed ? `${failed} failed` : 'ok');
  exit(failed ? 1 : 0);
})().catch(e => (console.log(e.message, e.stack), exit(1)));
