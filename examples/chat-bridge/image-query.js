/**
 * image-query: the GET side of the image API, every image of the store with its versions and operations. See
 * doc/IMAGES.md, "Journal, queries and surgical edits".
 */
import { readdir } from 'os';
import { json } from './errors.js';
import { entryDir, imageDir, loadEntry, readBytes } from './image-store.js';
import { imageSize, operations, sha256 } from './image-journal.js';

const type = name => (name.endsWith('.png') ? 'image/png' : name.endsWith('.webp') ? 'image/webp' : 'image/jpeg');

export const imageIds = (dir = imageDir()) => readdir(`${dir}/owned`)[0].filter(k => k[0] != '.' && loadEntry(k, dir));

/* versions of records from before the journal have no parent, size or hash of their own */
export function versionsOf(id, dir = imageDir()) {
  return (loadEntry(id, dir)?.versions ?? []).map((v, i) => {
    if(v.sha256) return { id: i + 1, ...v };
    const buf = readBytes(`${entryDir(id, dir)}/${v.file}`);
    return { id: i + 1, parent: i || null, op: i ? (v.region ? 'region-edit' : v.prompt ? 'edit' : 'refetch') : 'generate', ...v, ...(buf ? { sha256: sha256(buf), ...imageSize(buf) } : {}) };
  });
}

const view = (id, v, base) => {
  const at = `${base}/images/${id}/versions/${v.id}`;
  return { ...v, file: `${at}/file`, refs: (v.refs ?? []).map((_, i) => `${at}/refs/${i + 1}`), ...(v.composite ? { composite: { ...v.composite, file: `${at}/file?composite=1` } } : {}) };
};

const summary = (id, dir) => {
  const e = loadEntry(id, dir);
  return { id, site: e.site, url: e.url, prompt: e.prompt, versions: e.versions.length, created: e.versions[0]?.date ?? null, updated: e.versions.at(-1)?.date ?? null };
};

export function listImages({ since = null, until = null, chat = null, q = null } = {}, dir = imageDir()) {
  const want = q?.toLowerCase();
  return imageIds(dir)
    .filter(id => !chat || id == chat || loadEntry(id, dir).url == chat)
    .filter(id => !want || [loadEntry(id, dir).prompt, ...loadEntry(id, dir).versions.map(v => v.prompt)].some(p => p?.toLowerCase().includes(want)))
    .map(id => summary(id, dir))
    .filter(s => (!since || (s.updated ?? '') >= since) && (!until || (s.created ?? '') <= until))
    .sort((a, b) => (a.created ?? '').localeCompare(b.created ?? ''));
}

const missing = () => json({ error: { message: 'not found', type: 'invalid_request_error', code: 'image_not_found' } }, 404);

const picture = (path, name) => {
  const buf = readBytes(path);
  return buf ? new Response(buf, { headers: { 'content-type': type(name) } }) : missing();
};

/* the response for GET `path` (without /v1), null if the path is none of these */
export function queryRoute(req, path, dir = imageDir()) {
  const m = /^\/images(?:\/([\w-]+)(?:\/versions\/(\d+)(?:\/(file|refs\/(\d+)))?)?)?$/.exec(path);
  if(!m || ['files', 'generations', 'edits'].includes(m[1])) return null;
  const [, id, n, what, ref] = m,
    url = new URL(req.url),
    base = `${url.origin}/v1`,
    param = k => url.searchParams.get(k);
  const list = data => json({ object: 'list', data });
  if(!id) return list(listImages({ since: param('since'), until: param('until'), chat: param('chat'), q: param('q') }, dir));
  if(id == 'operations') return list(operations(dir).filter(o => !param('status') || o.status == param('status')));
  if(!loadEntry(id, dir)) return missing();
  const versions = versionsOf(id, dir);
  if(!n) return json({ ...summary(id, dir), versions: versions.map(v => view(id, v, base)), operations: operations(dir).filter(o => o.image == id) });
  const v = versions[n - 1];
  if(!v) return missing();
  if(!what) return json(view(id, v, base));
  const name = what == 'file' ? (param('composite') ? v.composite?.file : v.file) : v.refs?.[ref - 1];
  return name ? picture(`${entryDir(id, dir)}/${name}`, name) : missing();
}
