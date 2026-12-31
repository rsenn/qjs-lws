/**
 * images-api: gemini's image tool behind the OpenAI API - /v1/images/generations, /v1/images/edits and the chat
 * model "gemini-image". See doc/IMAGES.md, "OpenAI API (serve)".
 */
import { MAX_BYTES, MAX_FILES, loadAttachments, parseDataUrl, toBase64 } from './attachments.js';
import { BridgeError, SiteRefusal, failure, json } from './errors.js';
import { goTo, imageType, makeImage, parseRegion, reviseImage } from './images.js';
import { entryDir, findRecord, imageDir, keepComposite, loadEntry, makeDirs, readBytes, recordOf, setLogin, writeBytes, chatKey } from './image-store.js';
import { queryRoute } from './image-query.js';
import { USAGE_PAGE, quotaMeter, quotaView, retryAfter } from './image-quota.js';
import { loginId } from './logins.js';
import { composite } from './image-composite.js';
import { loadObjects, readObjects, saveObjects, selectObject } from './image-objects.js';
import { openTab } from './browser.js';
import { log } from './log.js';
import { setTimeout } from 'os';

export const IMAGE_MODEL = 'gemini-image';

const FILE_PATH = '/images/files/';
const FILE_NAME = /^img-[\w-]+(\.composite)?\.(jpeg|jpg|png|webp)$/;
/* a file url of an earlier answer, as a conversation carries it */
const FILE_LINK = /\/v1\/images\/files\/(img-[\w-]+(?:\.composite)?\.(?:jpeg|jpg|png|webp))/;

/* a request this bridge does not do */
export class BadRequest extends Error {
  constructor(message, code = 'invalid_request') {
    super(message);
    this.code = code;
  }
}

export const bytesOf = b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0)).buffer;

/* the box of the see-through pixels of RGBA `data` as [x, y, w, h] fractions, null if there is none. Runs in the
   page as well, so it stands for itself */
export function alphaBox(data, width, height) {
  let x0 = width,
    y0 = height,
    x1 = -1,
    y1 = -1;
  for(let y = 0; y < height; y++)
    for(let x = 0; x < width; x++)
      if(data[(y * width + x) * 4 + 3] < 128) {
        if(x < x0) x0 = x;
        if(x > x1) x1 = x;
        if(y < y0) y0 = y;
        if(y > y1) y1 = y;
      }
  if(x1 < 0) return null;
  return [x0 / width, y0 / height, (x1 + 1 - x0) / width, (y1 + 1 - y0) / height];
}

/* one input picture, a data URL (also as { url } or { image_url }) */
function picture(v, n) {
  const d = parseDataUrl(typeof v == 'string' ? v : (v?.url ?? v?.image_url?.url ?? v?.image_url));
  if(!d) throw new BadRequest(`image ${n}: want a base64 data: URL`);
  return d;
}

/* checks one input picture by its content and names it */
function checked({ b64 }, n) {
  const type = imageType(bytesOf(b64));
  if(!type) throw new BadRequest(`image ${n}: not a jpeg, png or webp image`);
  return { name: `image${n}${type.ext}`, mime: type.mime, b64 };
}

/* the fields of a generations or edits request -> { prompt, format, image (to edit), refs, mask } */
export function imageParams(kind, { model, prompt, n, response_format, images = [], mask = null, image_id = null, version = null, region = null, object = null, composite = false }) {
  if(model && model != IMAGE_MODEL) throw new BadRequest(`unknown image model "${model}", this bridge has ${IMAGE_MODEL}`, 'model_not_found');
  if(typeof prompt != 'string' || !prompt.trim()) throw new BadRequest('prompt is missing');
  if(n != null && Number(n) != 1) throw new BadRequest('n: one image per request');
  const format = response_format ?? 'b64_json';
  if(format != 'b64_json' && format != 'url') throw new BadRequest('response_format: b64_json or url');
  if(images.length > MAX_FILES) throw new BadRequest(`at most ${MAX_FILES} images`);
  if(images.reduce((sum, i) => sum + (i.b64.length * 3) / 4, 0) > MAX_BYTES) throw new BadRequest(`images exceed ${MAX_BYTES >> 20} MB`);
  const all = images.map((i, k) => checked(i, k + 1));
  if(kind == 'generations') {
    if(mask) throw new BadRequest('mask is for /images/edits');
    if(image_id || region || object) throw new BadRequest('image_id, region and object are for /images/edits');
    return { prompt: prompt.trim(), format, image: null, refs: all, mask: null };
  }
  if(!image_id && !all.length) throw new BadRequest('image is missing');
  if(version != null && !(image_id && /^[1-9]\d*$/.test(String(version)))) throw new BadRequest('version: a number from 1, with image_id');
  let box = null;
  if(region != null) {
    if(mask) throw new BadRequest('region or mask, not both');
    try {
      box = parseRegion(String(region));
    } catch(e) {
      throw new BadRequest('region: x,y,w,h in fractions 0..1 of the image');
    }
  }
  if(object != null && !(image_id && !box && !mask)) throw new BadRequest('object: with image_id, without region and mask');
  const combine = composite === true || composite == 'true' || composite == '1';
  if(combine && !box && !mask && object == null) throw new BadRequest('composite needs a region, a mask or an object');
  return { prompt: prompt.trim(), format, image: image_id ? null : all[0], refs: image_id ? all : all.slice(1), mask: mask ? mask.b64 : null, id: image_id, version: version == null ? null : Number(version), region: box, object: object == null ? null : String(object), composite: combine };
}

async function readFields(req) {
  if(!/^multipart\/form-data/i.test(req.headers.get('content-type') ?? '')) {
    const body = await req.json().catch(() => null);
    if(!body) throw new BadRequest('the body is neither JSON nor multipart/form-data');
    const images = [body.image ?? body.images ?? []].flat().map((v, k) => picture(v, k + 1));
    return { ...body, images, mask: body.mask ? picture(body.mask, 'mask') : null };
  }
  const form = await req.formData();
  const file = async v => (typeof v == 'string' ? picture(v, 'field') : { b64: toBase64(await v.arrayBuffer()) });
  const images = [];
  for(const v of [...form.getAll('image'), ...form.getAll('image[]')]) images.push(await file(v));
  const mask = form.get('mask');
  const text = name => form.get(name) ?? undefined;
  return { model: text('model'), prompt: text('prompt'), n: text('n'), response_format: text('response_format'), image_id: text('image_id'), version: text('version'), region: text('region'), object: text('object'), composite: text('composite'), images, mask: mask ? await file(mask) : null };
}

/* what a conversation asks: the last user message is the prompt, its pictures are references, `previous` names
   the picture of the last answer that had one */
export function chatParams(messages) {
  const user = messages.filter(m => m.role == 'user').at(-1);
  const prompt = (Array.isArray(user?.content) ? user.content.filter(p => p.type == 'text').map(p => p.text).join('\n') : (user?.content ?? '')).trim();
  if(!prompt) throw new BadRequest('the last user message has no text to use as prompt');
  let previous = null;
  for(const m of messages)
    if(m.role == 'assistant') previous = FILE_LINK.exec(typeof m.content == 'string' ? m.content : JSON.stringify(m.content ?? ''))?.[1] ?? previous;
  return { prompt, user, previous };
}

/* the region a mask PNG marks, decoded by the page */
async function maskRegion(chat, b64) {
  await chat.waitInput();
  const box = await chat.cdp.eval(`(async () => { const bytes = Uint8Array.from(atob(${JSON.stringify(b64)}), c => c.charCodeAt(0));
    const bmp = await createImageBitmap(new Blob([bytes]));
    const g = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d');
    g.drawImage(bmp, 0, 0);
    return (${alphaBox})(g.getImageData(0, 0, bmp.width, bmp.height).data, bmp.width, bmp.height); })()`);
  if(!box) throw new BadRequest('mask has no transparent pixel, nothing marks the region to edit');
  return box;
}

/* the error as a response of the OpenAI shape */
export function errorResponse(e) {
  if(e instanceof BadRequest) return json({ error: { message: e.message, type: 'invalid_request_error', code: e.code } }, 400);
  const f = failure(e, { chat: e.tab, ref: e.ref });
  return json(f.body, f.status, f.retry ? { 'retry-after': String(Math.ceil(f.retry)) } : {});
}

/* the routes for serve: `site` is the gemini entry, null when it is switched off. `deps` is for tests */
export function imageApi(bridge, site, deps = {}) {
  const { open = () => openTab(bridge, site), make = makeImage, revise = reviseImage, read = readObjects, select = selectObject, dir = imageDir(), timeout = 600 } = deps;
  /* several browser profiles: each is its own login with its own quota */
  const logins = () => (bridge?.logins?.rotating ? bridge.logins : null);
  const profile = () => bridge.browser('gemini').profile;
  const key = () => (logins() ? loginId(profile()) : '');
  const { quota = quotaMeter(() => openTab(bridge, { ...site, home: USAGE_PAGE }), dir, { key }) } = deps;
  let queue = Promise.resolve(),
    count = 0;

  /* one image job at a time, the page has one quota and one editor per chat */
  const exclusive = job => {
    const done = queue.then(job);
    queue = done.catch(() => {});
    return done;
  };

  /* goes to the profile of the login `owner`, `quota`: only while that one has some left */
  async function toOwner(owner, quota = true) {
    const at = owner && logins()?.profileOf('gemini', owner);
    if(at && at != profile() && !(quota && logins().until('gemini', at))) await logins().move('gemini', at, bridge);
  }

  /* what the request edits: { known } to revise in its chat, else { attach, from } for a new chat */
  function target({ id, version, image, region, mask, object }) {
    if(!id) {
      const known = image ? findRecord(bytesOf(image.b64), dir) : null;
      if((mask || region) && !known) throw new BadRequest('a region needs the newest version of an image this bridge made, the page can mark one only in the chat that made the image', 'mask_not_supported');
      return { known, attach: known ? null : image };
    }
    const entry = loadEntry(id, dir);
    const n = version ?? entry?.versions.length;
    if(!entry || !entry.versions[n - 1]) throw new BadRequest(`no image ${id}${version ? ` version ${version}` : ''}`, 'image_not_found');
    if(n == entry.versions.length) {
      const found = object == null ? null : loadObjects(chatKey(id), n, dir)?.objects.find(o => o.id == object);
      if(object != null && !found?.focus) throw new BadRequest(`no object ${object} in version ${n}, list them with GET /v1/images/${chatKey(id)}/versions/${n}/objects`, 'object_not_found');
      return { known: recordOf(entry, dir), found };
    }
    if(mask || region || object != null) throw new BadRequest(`version ${n} is not the newest (${entry.versions.length}), the page's editor marks a region only in the newest one`, 'version_not_editable');
    const b64 = toBase64(readBytes(`${entryDir(chatKey(id), dir)}/${entry.versions[n - 1].file}`));
    return { known: null, attach: checked({ b64 }, 0), from: { image: chatKey(id), version: n } };
  }

  /* the region of the newest result put onto its parent, saved beside it and as `base`.composite.png */
  async function combine(chat, url, region, base) {
    const entry = loadEntry(url, dir),
      [parent, made] = entry.versions.slice(-2),
      read = name => toBase64(readBytes(`${entryDir(chatKey(url), dir)}/${name}`));
    const r = await composite(chat, read(parent.composite?.file ?? parent.file), read(made.file), region);
    const png = bytesOf(r.b64),
      about = { region, changed_outside: r.changed_outside, scaled: r.scaled };
    keepComposite(url, png, about, dir);
    writeBytes(`${base}.composite.png`, png);
    return { file: `${base}.composite.png`, about };
  }

  /* runs one request on the page, returns { name (file in `dir`), id, version, composite } */
  const run = p =>
    exclusive(async () => {
      const { prompt, mask = null } = p;
      let { refs = [], region = null } = p;
      let { known = null, attach = null, from = null, found = null } = target(p);
      /* an object is selected in the editor, its focus square stands for the region */
      const chosen = found ? { select: chat => select(chat, found), object: { id: found.id, label: found.label } } : {};
      if(found) region = found.focus;
      let pictures = attach ? [attach, ...refs] : refs;
      if(pictures.length > MAX_FILES) throw new BadRequest(`at most ${MAX_FILES} images`);
      makeDirs(dir);
      await logins()?.rotate('gemini', bridge);
      const own = known && loadEntry(known.record.url, dir);
      await toOwner(own?.login);
      const base = `${dir}/img-${Date.now()}-${++count}`;
      const before = await quota.read();
      const tab = await open();
      let login = null;
      /* the newest picture of the unreachable chat goes into a new one */
      const anew = () => {
        from = { image: chatKey(own.url), version: own.versions.length };
        pictures = [checked({ b64: toBase64(readBytes(`${entryDir(chatKey(own.url), dir)}/${own.versions.at(-1).file}`)) }, 0), ...refs];
        if(pictures.length > MAX_FILES) throw new BadRequest(`at most ${MAX_FILES} images`);
        known = null;
      };
      try {
        login = await logins()?.identify('gemini', tab.chat.cdp, profile());
        /* its chat is out of reach: the newest picture goes into a new one */
        if(login && logins()?.other(own?.login, login)) {
          if(region || mask || found) throw new BadRequest(`the login that made image ${chatKey(own.url)} has no quota or is not signed in, a region or object can only be edited in its chat`, 'image_other_login');
          anew();
        }
        if(mask) region = await maskRegion(tab.chat, mask);
        let made;
        if(known)
          try {
            made = await revise(tab.chat, { ...known, ...chosen, base, prompt, region, refs: pictures, timeout, mask });
          } catch(e) {
            /* thrown before anything is sent */
            if(e.code != 'chat_not_found' || !own || region || mask || found) throw e;
            anew();
            await tab.chat.cdp.send('Page.navigate', { url: site.home });
          }
        made ??= await make(tab.chat, { base, prompt, refs: pictures, timeout, from });
        const url = made.url ?? known?.record.url;
        if(login && url) setLogin(url, login, dir);
        const done = { name: made.file, id: url ? chatKey(url) : undefined, version: url ? loadEntry(url, dir)?.versions.length : undefined };
        if(p.composite) {
          const c = await combine(tab.chat, url, region, base);
          Object.assign(done, { name: c.file, composite: c.about });
        }
        done.name = done.name.slice(done.name.lastIndexOf('/') + 1);
        quota.job(known ? 'edit' : 'generate', before, await quota.read());
        return done;
      } catch(e) {
        if(!(e instanceof BadRequest)) Object.assign(e, { tab: tab.chat, ref: known ? { url: known.record.url } : undefined });
        /* the meters say when, better than a guess */
        if(e.kind == 'rate_limit') {
          e.retry = retryAfter((await quota.read()) ?? before) ?? e.retry;
          logins()?.refused('gemini', e, login);
          /* another profile is free: the next request goes there */
          if(logins()?.spare('gemini', bridge.browsers.map(b => b.profile), profile())) e.retry = 1;
        }
        log('image', 'failed', { error: e.message });
        throw e;
      } finally {
        await tab.close().catch(() => {});
      }
    });

  const link = (req, name) => `${new URL(req.url).origin}/v1${FILE_PATH}${name}`;

  async function images(req, kind) {
    const p = imageParams(kind, await readFields(req));
    const { name, id, version, composite: about } = await run(p);
    const data = p.format == 'url' ? { url: link(req, name) } : { b64_json: toBase64(readBytes(`${dir}/${name}`)) };
    return json({ created: Math.floor(Date.now() / 1000), data: [{ ...data, id, version, composite: about }] });
  }

  async function completion(req, body) {
    const { prompt, user, previous } = chatParams(body.messages ?? []);
    const refs = (await loadAttachments([user]).catch(e => Promise.reject(new BadRequest(e.message, e.code)))).map(checked);
    const before = previous && readBytes(`${dir}/${previous}`);
    const image = before ? checked({ b64: toBase64(before) }, 0) : null;
    const answer = async () => `![image](${link(req, (await run({ prompt, image, refs })).name)})`;
    const head = { id: `chatcmpl-img-${Date.now()}`, created: Math.floor(Date.now() / 1000), model: IMAGE_MODEL };
    const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

    if(!body.stream) return json({ ...head, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: await answer() }, finish_reason: 'stop' }], usage });

    const chunk = (delta, finish_reason = null) => `data: ${JSON.stringify({ ...head, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    return new Response(
      new ReadableStream({
        async start(c) {
          let open = true;
          const emit = text => {
            try {
              c.enqueue(text);
            } catch(e) {
              open = false;
            }
          };
          /* a picture takes minutes: comment lines keep the connection from looking dead */
          const ping = () => open && (emit(': wait\n\n'), setTimeout(ping, 15000));
          emit(chunk({ role: 'assistant' }));
          setTimeout(ping, 15000);
          try {
            emit(chunk({ content: await answer() }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
          } catch(e) {
            emit(`data: ${await errorResponse(e).text()}\n\n`);
          }
          open = false;
          try {
            c.close();
          } catch(e) {}
        },
      }),
      { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } },
    );
  }

  /* GET /images/{id}/versions/{n}/objects[/{obj}/thumbnail], null if `path` is neither. The list is read from
     the editor once, then kept; only the newest version can be read there */
  async function objects(req, path) {
    const m = /^\/images\/([\w-]+)\/versions\/(\d+)\/objects(?:\/([\w-]+)\/thumbnail)?$/.exec(path);
    if(!m) return null;
    const [, id, n, obj] = m,
      entry = loadEntry(id, dir);
    const missing = what => json({ error: { message: `no ${what}`, type: 'invalid_request_error', code: `${what.split(' ')[0]}_not_found` } }, 404);
    if(!entry?.versions[n - 1]) return missing(`image ${id} version ${n}`);
    const key = chatKey(id);
    if(obj) {
      const name = loadObjects(key, n, dir)?.objects.find(o => o.id == obj)?.thumbnail,
        buf = name ? readBytes(`${entryDir(key, dir)}/${name}`) : null;
      return buf ? new Response(buf, { headers: { 'content-type': 'image/jpeg' } }) : missing(`object ${obj}`);
    }
    let list = new URL(req.url).searchParams.get('refresh') ? null : loadObjects(key, n, dir);
    if(!list) {
      if(Number(n) != entry.versions.length) throw new BadRequest(`version ${n} is not the newest (${entry.versions.length}), the page's editor shows only the newest one`, 'version_not_editable');
      list = await exclusive(async () => {
        await toOwner(entry.login, false);
        const tab = await open();
        try {
          await goTo(tab.chat, entry.url);
          return saveObjects(key, Number(n), await read(tab.chat), dir);
        } catch(e) {
          Object.assign(e, { tab: tab.chat, ref: { url: entry.url } });
          throw e;
        } finally {
          await tab.close().catch(() => {});
        }
      });
    }
    const at = `${new URL(req.url).origin}/v1/images/${key}/versions/${n}/objects`;
    return json({ object: 'list', read: list.read, data: list.objects.map(o => (o.thumbnail ? { ...o, thumbnail: `${at}/${o.id}/thumbnail` } : o)) });
  }

  function file(name) {
    const buf = FILE_NAME.test(name) ? readBytes(`${dir}/${name}`) : null;
    if(!buf) return json({ error: { message: 'not found' } }, 404);
    return new Response(buf, { headers: { 'content-type': imageType(buf)?.mime ?? 'application/octet-stream' } });
  }

  /* the response if the request is for images, else null and its body is still unread */
  async function route(req, path) {
    if(!site) return null;
    try {
      if(path.startsWith(FILE_PATH) && req.method == 'GET') return file(path.slice(FILE_PATH.length));
      if(req.method == 'GET' && path == '/images/quota') {
        if(new URL(req.url).searchParams.get('refresh') || !quota.state().reading) await quota.read();
        return json(quotaView(quota.state()));
      }
      if(req.method == 'GET') return (await objects(req, path)) ?? queryRoute(req, path, dir);
      if(req.method != 'POST') return null;
      if(path == '/images/generations') return await images(req, 'generations');
      if(path == '/images/edits') return await images(req, 'edits');
      if(path != '/chat/completions') return null;
      const body = await req.clone().json().catch(() => null);
      return body?.model == IMAGE_MODEL ? await completion(req, body) : null;
    } catch(e) {
      return errorResponse(e);
    }
  }

  return { route, models: site ? [{ id: IMAGE_MODEL, object: 'model', owned_by: 'chat-bridge', capabilities: { vision: true, tools: false } }] : [] };
}
