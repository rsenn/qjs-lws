/** tests of image-cli.js over images-api.js, with the page faked: no browser, nothing sent */
import { imageApi } from './images-api.js';
import { imagesCommand, parseImages, parseTarget, remoteApi, writePicture } from './image-cli.js';
import { keep, makeDirs, readBytes } from './image-store.js';
import { toBase64 } from './attachments.js';
import { json } from './errors.js';
import { serve } from '../../lib/serve.js';
import { URL } from '../../lib/lws/url.js';
import { exit, getenv, open } from 'std';

await 0; /* qjsm ends silently with status 0 on a throw before the first await */

let failed = 0;
const check = (name, ok) => ok || (failed++, console.log('FAIL', name));
const throws = async (f, text) => {
  try {
    await f();
  } catch(e) {
    return e.message.includes(text);
  }
  return false;
};

const png = tag => Uint8Array.from('\x89PNG\r\n\x1a\n' + tag, c => c.charCodeAt(0)).buffer;
const put = (path, data) => {
  const f = open(path, 'wb');
  if(typeof data == 'string') f.puts(data);
  else f.write(data, 0, data.byteLength);
  f.close();
};
const same = (path, tag) => new Uint8Array(readBytes(path)).join() == new Uint8Array(png(tag)).join();

(async () => {
  const dir = `${getenv('TMPDIR') ?? '/tmp'}/image-cli-test-${Date.now()}`,
    out = `${dir}/out`;
  makeDirs(out);
  const calls = [];
  let serial = 0;
  const made = (base, url, prompt, refs = []) => {
    const file = `${base}.png`;
    put(file, png(`made ${++serial}`));
    put(base + '.json', JSON.stringify({ url, versions: [{ file }] }));
    keep({ site: 'gemini', url, sidecar: base + '.json', file, prompt, refs }, dir);
    return { file, url };
  };
  const api = imageApi(null, {}, {
    dir,
    open: async () => ({ chat: {}, close: async () => {} }),
    make: async (chat, { base, prompt, refs }) => (calls.push({ prompt, refs: refs.length }), made(base, `http://chat/c${calls.length}`, prompt, refs)),
    revise: async (chat, { record, base, prompt, region }) => (calls.push({ prompt, region }), made(base, record.url, prompt)),
  });
  const run = (...words) => imagesCommand(api, parseImages(words), 'http://127.0.0.1:1');

  check('target', parseTarget('ab-1:2').version == 2 && parseTarget('a').version === null && parseTarget('/x.png') === null);
  check('words', parseImages(['edit', 'c1', 'say x=y', 'o', 'region=0,0,1,1']).args[1] == 'say x=y');
  check('flags', parseImages(['edit', 'c1', 'p', 'o'], { region: '0,0,1,1', ref: null }).opt.region == '0,0,1,1');
  check('unknown', await throws(async () => parseImages(['drop']), 'unknown'));
  check('arguments', await throws(async () => parseImages(['generate', 'p']), 'number of arguments'));

  put(`${dir}/style.png`, png('style'));
  put(`${dir}/prompt.txt`, 'a gauge\n');
  const first = await run('generate', `@${dir}/prompt.txt`, `${out}/a.png`, `ref=${dir}/style.png`);
  check('generate', calls[0].prompt == 'a gauge' && calls[0].refs == 1 && first.id == 'c1' && first.version == 1 && first.file == `${out}/a.png` && same(first.file, 'made 1'));
  const second = await run('edit', 'c1', 'bluer', `${out}/a.png`, 'region=0.1,0.2,0.3,0.4');
  check('edit, nothing written over', calls[1].region.join() == '0.1,0.2,0.3,0.4' && second.version == 2 && second.file == `${out}/a-2.png` && same(`${out}/a.png`, 'made 1'));
  check('api errors', await throws(() => run('edit', 'none', 'p', `${out}/x`), 'image_not_found'));
  check('old version', await throws(() => run('edit', 'c1:1', 'p', `${out}/x`, 'region=0,0,1,1'), 'version_not_editable'));
  check('list', (await run('list', 'GAUGE')).length == 1 && !(await run('list', 'zebra')).length);
  check('info', (await run('info', 'c1')).versions.length == 2);
  check('link', (await run('link', 'c1:1')).file == 'http://127.0.0.1:1/v1/images/c1/versions/1/file');
  const got = await run('get', 'c1:1', `${out}/got`);
  check('get', got.file == `${out}/got.png` && same(got.file, 'made 1'));
  check('ref', same((await run('get', 'c1:1', `${out}/r`, 'ref=1')).file, 'style'));
  check('picture name', writePicture(`${out}/got.jpg`, png('z')) == `${out}/got-2.png`);

  /* --listen: the same commands against a running serve */
  const server = serve({ port: 0, hostname: '127.0.0.1', fetch: req => api.route(req, new URL(req.url).pathname.replace(/^\/v1/, '')) });
  const origin = `http://127.0.0.1:${server.port}`;
  const remote = (...words) => imagesCommand(remoteApi(origin), parseImages(words), origin);
  const sent = calls.length;
  const there = await remote('generate', 'a dial', `${out}/remote.png`);
  check('served generate', calls.length == sent + 1 && calls.at(-1).prompt == 'a dial' && there.version == 1 && same(there.file, `made ${serial}`));
  check('served get', same((await remote('get', 'c1:1', `${out}/remote-got`)).file, 'made 1'));
  check('served errors', await throws(() => remote('info', 'none'), 'image_not_found'));
  server.stop(true);
  check('nobody there', await throws(() => imagesCommand(remoteApi('http://127.0.0.1:1'), parseImages(['list']), 'http://127.0.0.1:1'), 'no chat-bridge serves'));

  console.log(failed ? `${failed} failed` : 'ok');
  exit(failed ? 1 : 0);
})().catch(e => (console.log(e.message, e.stack), exit(1)));
