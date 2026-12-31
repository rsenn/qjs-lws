/**
 * image-store: chat-bridge's own durable record of every image it made, one directory per chat. See
 * doc/IMAGES.md, "Ownership".
 */
import { getenv, loadFile, open, SEEK_END, SEEK_SET } from 'std';
import { mkdir, readdir, realpath, stat } from 'os';
import { imageSize, sha256 } from './image-journal.js';

export const imageDir = () => `${getenv('XDG_DATA_HOME') || `${getenv('HOME') ?? '.'}/.local/share`}/chat-bridge/images`;

export function makeDirs(path) {
  let p = '';
  for(const d of path.split('/')) {
    p += d + '/';
    if(d) mkdir(p, 0o700);
  }
}

export function readBytes(path) {
  const f = open(path, 'rb');
  if(!f) return null;
  f.seek(0, SEEK_END);
  const buf = new ArrayBuffer(f.tell());
  f.seek(0, SEEK_SET);
  f.read(buf, 0, buf.byteLength);
  f.close();
  return buf;
}

export function writeBytes(path, buf) {
  const f = open(path, 'wb');
  if(!f || f.write(buf, 0, buf.byteLength) != buf.byteLength) throw new Error(`cannot write ${path}`);
  f.close();
}

export function sameBytes(a, b) {
  if(a.byteLength != b.byteLength) return false;
  const x = new Uint8Array(a),
    y = new Uint8Array(b);
  return x.every((v, i) => v == y[i]);
}

/* a chat is known by the last part of its address, which is also the id its sidebar entry has */
export const chatKey = ref =>
  String(ref ?? '')
    .split(/[?#]/)[0]
    .replace(/\/+$/, '')
    .split('/')
    .pop()
    .replace(/[^\w-]/g, '_');

export const entryDir = (key, dir) => `${dir}/owned/${key}`;

export function loadEntry(ref, dir = imageDir()) {
  const text = chatKey(ref) && loadFile(`${entryDir(chatKey(ref), dir)}/record.json`);
  return text ? JSON.parse(text) : null;
}

export const holdsImages = (ref, dir = imageDir()) => !!chatKey(ref) && !stat(`${entryDir(chatKey(ref), dir)}/record.json`)[1];

function storeEntry(entry, dir) {
  const path = `${entryDir(chatKey(entry.url), dir)}/record.json`;
  makeDirs(entryDir(chatKey(entry.url), dir));
  const f = open(path, 'w');
  if(!f) throw new Error(`cannot write ${path}`);
  f.puts(JSON.stringify(entry, null, 2) + '\n');
  f.close();
}

/* takes the chat into the store, `sidecar` is the record beside the caller's image */
export function claim({ site, url, prompt = null, sidecar = null }, dir = imageDir()) {
  if(!chatKey(url)) throw new Error(`no chat address to keep an image of: ${url}`);
  const entry = loadEntry(url, dir) ?? { site, url, prompt, sidecar: null, versions: [] };
  if(sidecar) entry.sidecar = realpath(sidecar)[0] ?? sidecar;
  storeEntry(entry, dir);
  return entry;
}

/* notes the login whose chat this is */
export function setLogin(url, login, dir = imageDir()) {
  const entry = loadEntry(url, dir);
  if(entry) storeEntry(Object.assign(entry, { login }), dir);
}

/* copies the picture `file` and its references [{ name, b64 }] into the chat's entry as its newest version.
   The bytes of the newest one add nothing. `op` is the operation that made it */
export function keep({ site, url, sidecar, file, prompt = null, region = null, refs = [], op = null, date = new Date().toISOString() }, dir = imageDir()) {
  const entry = claim({ site, url, prompt, sidecar }, dir),
    own = entryDir(chatKey(url), dir),
    buf = readBytes(file),
    last = entry.versions.at(-1);
  if(!buf) throw new Error(`cannot read ${file}`);
  const newest = last && readBytes(`${own}/${last.file}`);
  if(newest && sameBytes(buf, newest)) return entry;
  const n = entry.versions.length + 1,
    name = `v${n}${/\.\w+$/.exec(file)?.[0] ?? ''}`;
  writeBytes(`${own}/${name}`, buf);
  const kept = refs.map((r, i) => {
    const ref = `v${n}-ref${i + 1}-${r.name.replace(/[^\w.-]/g, '_')}`;
    writeBytes(`${own}/${ref}`, Uint8Array.from(atob(r.b64), c => c.charCodeAt(0)).buffer);
    return ref;
  });
  const kind = n == 1 ? 'generate' : prompt === null ? 'refetch' : region ? 'region-edit' : 'edit';
  entry.versions.push({ file: name, parent: n - 1 || null, op: kind, ...(op ? { operation: op } : {}), ...(prompt !== null ? { prompt, region } : {}), ...(kept.length ? { refs: kept } : {}), sha256: sha256(buf), ...imageSize(buf), date });
  storeEntry(entry, dir);
  return entry;
}

/* notes the composite of the newest version beside it, `png` its bytes */
export function keepComposite(url, png, about, dir = imageDir()) {
  const entry = loadEntry(url, dir),
    n = entry.versions.length,
    file = `v${n}.composite.png`;
  writeBytes(`${entryDir(chatKey(url), dir)}/${file}`, png);
  entry.versions[n - 1].composite = { file, ...about };
  storeEntry(entry, dir);
  return file;
}

/* the record to revise the entry's chat by: the one beside the caller's image if it is still there, else one
   inside the store */
export function recordOf(entry, dir = imageDir()) {
  const own = entryDir(chatKey(entry.url), dir),
    beside = entry.sidecar && loadFile(entry.sidecar);
  if(beside) return { path: entry.sidecar, record: JSON.parse(beside) };
  const versions = entry.versions.map(v => ({ ...v, file: `${own}/${v.file}` }));
  return { path: `${own}/sidecar.json`, record: { site: entry.site, url: entry.url, prompt: entry.prompt, versions } };
}

/* the chat whose newest version, or its composite, holds these bytes, as { path, record } */
export function findRecord(buf, dir = imageDir()) {
  for(const key of readdir(`${dir}/owned`)[0]) {
    if(key[0] == '.') continue;
    const entry = loadEntry(key, dir),
      last = entry?.versions.at(-1);
    const same = name => {
      const own = name && readBytes(`${entryDir(key, dir)}/${name}`);
      return !!own && sameBytes(buf, own);
    };
    if(same(last?.file) || same(last?.composite?.file)) return recordOf(entry, dir);
  }
  return null;
}
