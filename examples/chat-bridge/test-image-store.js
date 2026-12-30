/** tests of image-store.js, in a directory of its own */
import { chatKey, claim, findRecord, holdsImages, keep, loadEntry, readBytes } from './image-store.js';
import { Chats } from './chats.js';
import { exit, getenv, open, setenv } from 'std';
import { mkdir, remove } from 'os';

await 0; /* qjsm ends silently with status 0 on a throw before the first await */

let failed = 0;
const check = (name, ok) => ok || (failed++, console.log('FAIL', name));

const dir = `${getenv('TMPDIR') ?? '/tmp'}/image-store-test-${Date.now()}`;
mkdir(dir);
const bytes = t => Uint8Array.from(t, c => c.charCodeAt(0)).buffer;
const put = (name, text) => {
  const f = open(`${dir}/${name}`, 'w');
  f.puts(text);
  f.close();
  return `${dir}/${name}`;
};
const url = 'https://gemini.google.com/app/abc123?hl=de';

check('key', chatKey(url) == 'abc123' && chatKey('abc123') == 'abc123' && chatKey(null) == '' && chatKey('a/..') == '__');
check('nothing yet', !holdsImages(url, dir) && findRecord(bytes('one'), dir) === null);
claim({ site: 'gemini', url, prompt: 'a dash' }, dir);
check('claimed before a picture', holdsImages('abc123', dir) && loadEntry(url, dir).versions.length == 0);

const sidecar = put('a.json', JSON.stringify({ site: 'gemini', url, versions: [] }));
keep({ site: 'gemini', url, sidecar, file: put('a.png', 'one'), prompt: 'a dash', refs: [{ name: 'my ref.png', b64: btoa('style') }] }, dir);
keep({ site: 'gemini', url, sidecar, file: put('b.png', 'one') }, dir);
let entry = loadEntry(url, dir);
check('same bytes add nothing', entry.versions.length == 1 && entry.versions[0].refs[0] == 'v1-ref1-my_ref.png');
check('references copied', String.fromCharCode(...new Uint8Array(readBytes(`${dir}/owned/abc123/v1-ref1-my_ref.png`))) == 'style');

keep({ site: 'gemini', url, sidecar, file: put('c.png', 'two'), prompt: 'redder', region: [0, 0, 1, 1] }, dir);
entry = loadEntry(url, dir);
check('versions', entry.versions.map(v => v.file).join() == 'v1.png,v2.png' && entry.versions[1].region.length == 4);
remove(`${dir}/a.png`);
remove(`${dir}/c.png`);
check('own copy', readBytes(`${dir}/owned/abc123/v2.png`).byteLength == 3);
check('newest is known', findRecord(bytes('two'), dir)?.path.endsWith('a.json') && findRecord(bytes('one'), dir) === null);
remove(sidecar);
const lost = findRecord(bytes('two'), dir);
check('known without the record beside it', lost.path == `${dir}/owned/abc123/sidecar.json` && lost.record.url == url && lost.record.versions[1].file == `${dir}/owned/abc123/v2.png`);

/* a chat with an image is not deleted, force or not. The guard reads the default store */
(async () => {
  const chats = new Chats({}, { name: 'Gemini', home: 'https://gemini.google.com/app' });
  Object.assign(chats, { find: async () => ({ id: 'abc123', title: 'cb-1', designator: 'cb-1' }) });
  const home = getenv('XDG_DATA_HOME');
  setenv('XDG_DATA_HOME', dir + '/data');
  claim({ site: 'gemini', url });
  const r = await chats.delete('cb-1', { force: true });
  check('delete refused', !r.ok && /never deleted/.test(r.why));
  console.log(failed ? `${failed} failed` : 'ok');
  exit(failed ? 1 : 0);
})().catch(e => (console.log(e.message, e.stack), exit(1)));
