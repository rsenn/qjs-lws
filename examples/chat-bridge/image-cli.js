/**
 * image-cli: the `images` command, the image API of images-api.js on the command line. See doc/IMAGES.md,
 * "Command line: images".
 */
import { loadFile } from 'std';
import { fetch } from '../../lib/fetch.js';
import { stat } from 'os';
import { toBase64 } from './attachments.js';
import { freeName, imageType } from './images.js';
import { imageApi } from './images-api.js';
import { chatKey, readBytes, writeBytes } from './image-store.js';

export const USAGE = `Usage: chat-bridge images SUB ...
  generate PROMPT OUT      a new picture [ref=FILE,...] style references
  edit TARGET PROMPT OUT   TARGET is ID, ID:N or a picture file [ref=FILE,...]
                           [region=X,Y,W,H (0..1) | mask=FILE | object=OBJ] [composite=1]
  list [TEXT]              [since=DATE] [until=DATE] [chat=URL]
  info ID                  versions and operations of one image
  ops [STATUS]             every operation: pending, sent, done, failed
  link ID[:N]              the chat's address and the version's file address on a running serve
  get ID[:N] [OUT]         write a version's picture [composite=1] [ref=K] its K-th reference
  objects ID[:N]           the objects the page's editor finds [refresh=1] [thumbs=DIR]
  quota                    gemini's usage meters and their reset times [refresh=1]
--listen PORT: the serve on PORT does it, else this command drives a browser itself.
PROMPT is the text or @FILE. Only generate and edit send a prompt (quota). Nothing is written over.`;

const KEYS = ['region', 'mask', 'object', 'composite', 'ref', 'since', 'until', 'chat', 'refresh', 'thumbs'];
const TAKES = { generate: [2, 2], edit: [3, 3], list: [0, 1], info: [1, 1], ops: [0, 1], link: [1, 1], get: [1, 2], objects: [1, 1], quota: [0, 0] };

/* `words` after "images" -> { sub, args, opt }, `opt` the key=value words */
export function parseImages([sub, ...words], given = {}) {
  if(!TAKES[sub]) throw new Error(`images: unknown "${sub ?? ''}"\n${USAGE}`);
  const args = [],
    opt = Object.fromEntries(Object.entries(given).filter(([, v]) => v != null));
  for(const w of words) {
    const m = /^(\w+)=(.*)$/s.exec(w);
    if(m && KEYS.includes(m[1])) opt[m[1]] = m[2];
    else args.push(w);
  }
  const [min, max] = TAKES[sub];
  if(args.length < min || args.length > max) throw new Error(`images ${sub}: wrong number of arguments\n${USAGE}`);
  return { sub, args, opt };
}

/* "ID" or "ID:N" -> { id, version }, null for anything else */
export function parseTarget(text) {
  const m = /^([\w-]+)(?::([1-9]\d*))?$/.exec(text);
  return m ? { id: m[1], version: m[2] ? Number(m[2]) : null } : null;
}

const exists = path => !stat(path)[1];

/* writes `buf` as OUT with the extension of its type, beside an existing file instead of over it */
export function writePicture(out, buf) {
  const stem = out.replace(/\.(jpe?g|png|webp)$/i, ''),
    ext = imageType(buf)?.ext ?? '.bin',
    path = freeName(stem, b => exists(b + ext)) + ext;
  writeBytes(path, buf);
  return path;
}

const dataUrl = path => {
  const buf = readBytes(path),
    type = buf && imageType(buf);
  if(!type) throw new Error(`${path}: cannot read it as a jpeg, png or webp image`);
  return `data:${type.mime};base64,${toBase64(buf)}`;
};

const promptOf = text => {
  const prompt = text.startsWith('@') ? loadFile(text.slice(1))?.trim() : text;
  if(!prompt) throw new Error(`cannot read a prompt from ${text}`);
  return prompt;
};

/* one request to the API's router, throws its error */
async function call(api, origin, path, body = null) {
  const req = { url: origin + '/v1' + path, method: body ? 'POST' : 'GET', headers: { get: () => 'application/json' }, json: async () => body };
  const res = await api.route(req, path.split('?')[0]);
  if(res?.ok) return res;
  const e = res ? (await res.json()).error : { message: 'no such image request, is gemini switched off?' };
  throw new Error(`${e.code ?? e.type ?? 'error'}: ${e.message}`);
}

const query = (opt, names) => {
  const q = names.filter(n => opt[n]).map(n => `${n}=${encodeURIComponent(opt[n])}`);
  return q.length ? '?' + q.join('&') : '';
};

/* runs one `images` command line against `api`, returns what to print */
export async function imagesCommand(api, { sub, args, opt }, origin) {
  const get = async path => (await call(api, origin, path)).json();
  const list = opt.ref && sub != 'get' ? String(opt.ref).split(',').filter(Boolean) : [];

  if(sub == 'generate' || sub == 'edit') {
    const [target, text, out] = sub == 'edit' ? args : [null, ...args];
    const body = { prompt: promptOf(text), images: list.map(dataUrl) };
    if(target) {
      const t = parseTarget(target);
      if(t && !exists(target)) Object.assign(body, { image_id: t.id }, t.version ? { version: t.version } : {});
      else body.images.unshift(dataUrl(target));
      for(const k of ['region', 'object', 'composite']) if(opt[k] != null) body[k] = opt[k];
      if(opt.mask) body.mask = dataUrl(opt.mask);
    }
    const res = await (await call(api, origin, sub == 'edit' ? '/images/edits' : '/images/generations', body)).json();
    const { b64_json, ...about } = res.data[0];
    return { file: writePicture(out, Uint8Array.from(atob(b64_json), c => c.charCodeAt(0)).buffer), ...about };
  }
  if(sub == 'list') return (await get('/images' + query({ ...opt, q: args[0] }, ['q', 'since', 'until', 'chat']))).data;
  if(sub == 'ops') return (await get('/images/operations' + query({ status: args[0] }, ['status']))).data;
  if(sub == 'quota') return get('/images/quota' + query(opt, ['refresh']));
  if(sub == 'info') return get(`/images/${chatKey(args[0])}`);

  const t = parseTarget(args[0]);
  if(!t) throw new Error(`images ${sub}: want ID or ID:N, not "${args[0]}"`);
  const info = await get(`/images/${t.id}`),
    n = t.version ?? info.versions.length,
    at = `/images/${info.id}/versions/${n}`;

  if(sub == 'link') return { id: info.id, version: n, chat: info.url, file: (await get(at)).file };
  if(sub == 'get') {
    const part = opt.ref ? `/refs/${opt.ref}` : '/file' + query(opt, ['composite']);
    const buf = await (await call(api, origin, at + part)).arrayBuffer();
    return { file: writePicture(args[1] ?? `${info.id}-v${n}${opt.ref ? `-ref${opt.ref}` : opt.composite ? '-composite' : ''}`, buf) };
  }
  const found = await get(`${at}/objects${query(opt, ['refresh'])}`);
  if(opt.thumbs)
    for(const o of found.data) if(o.thumbnail) o.thumbnail = writePicture(`${opt.thumbs}/${info.id}-v${n}-${o.id}`, await (await call(api, origin, `${at}/objects/${o.id}/thumbnail`)).arrayBuffer());
  return found;
}

/* the API of the serve on `origin`, as imagesCommand() takes it */
export const remoteApi = origin => ({
  route: async req => {
    const body = req.method == 'POST' ? JSON.stringify(await req.json()) : undefined;
    try {
      return await fetch(req.url, { method: req.method, headers: { 'content-type': 'application/json' }, body });
    } catch(e) {
      throw new Error(`no chat-bridge serves ${origin} (--listen): ${e.message}`);
    }
  },
});

/* wiring for chat-bridge.js: `site` is the gemini entry */
export async function runImagesCli(o, bridge, site) {
  const words = o.rest.slice(1);
  if(!words.length || words[0] == 'help') return console.log(USAGE);
  const origin = `http://127.0.0.1:${o.listen}`;
  const api = o.given.has('listen') ? remoteApi(origin) : imageApi(bridge, site, o.given.has('timeout') ? { timeout: o.timeout } : {});
  const made = await imagesCommand(api, parseImages(words, { region: o.region, ref: o.ref }), origin);
  console.log(JSON.stringify(made, null, 2));
}
