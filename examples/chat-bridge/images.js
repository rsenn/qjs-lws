/**
 * images: the image tool of the gemini page - select it, send a prompt, wait for the picture.
 */
import { sleep } from './chat.js';
import { BridgeError, SiteRefusal } from './errors.js';
import { takeDraft, putBack } from './draft.js';
import { log } from './log.js';
import { openTab } from './browser.js';
import { MAX_BYTES, MAX_FILES, toBase64 } from './attachments.js';
import { chatKey, claim, keep, readBytes } from './image-store.js';
import { begin, note } from './image-journal.js';
import { loadFile, open } from 'std';
import { mkdir, readdir, realpath, remove, rename, stat } from 'os';

/* clicks as a person's pointer does, angular ignores a bare click() on some controls */
const PRESS = `e => { for(const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'])
  e.dispatchEvent(new (t.startsWith('pointer') ? PointerEvent : MouseEvent)(t, { bubbles: true, button: 0 })); }`;

const PLUS = `[...document.querySelectorAll('input-area-v2 button[aria-haspopup=menu]')].find(b => b.querySelector('mat-icon[data-mat-icon-name=plus]'))`;
const TAG = `!!document.querySelector('toolbox-drawer mat-icon[data-mat-icon-name=image_create]')`;

/* puts the "create image" tag into the prompt box. The menu is now and then not there in time on a loaded
   page, nothing is sent here, so it is tried again. A signed out page lists the entry disabled */
export async function selectImageTool(chat, tries = 3) {
  if(await chat.cdp.eval(TAG)) return;
  const missing = await chat.cdp.eval(`(async () => { const press = ${PRESS}, wait = () => new Promise(r => setTimeout(r, 200));
    const item = () => [...document.querySelectorAll('[role=menuitemcheckbox]')].find(x => x.querySelector('mat-icon[data-mat-icon-name=image_create]') || /Bild erstellen|Create image/i.test(x.innerText));
    const ready = () => item() && item().getAttribute('aria-disabled') != 'true';
    let missing = '';
    for(let n = 0; n < ${tries}; n++) {
      let e;
      for(let i = 0; i < 25 && !(e = ${PLUS}); i++) await wait();
      if(!e) { missing = 'no plus button'; continue; }
      /* a press on an open menu would close it */
      if(!item()) press(e);
      for(let i = 0; i < 25 && !ready(); i++) await wait();
      if(!ready()) {
        if(item() && document.querySelector('a[href*=ServiceLogin]')) return 'signed out';
        missing = item() ? 'the menu entry is disabled' : 'no menu entry';
        continue;
      }
      press(item());
      for(let i = 0; i < 25; i++, await wait()) if(${TAG}) return '';
      missing = 'no tag after the menu entry';
    }
    return missing; })()`);
  if(missing == 'signed out') throw new SiteRefusal('login', 'gemini is signed out, its "create image" tool is disabled: sign in, nothing sent');
  if(missing) throw new BridgeError('page_changed', `the "create image" tool could not be selected (${missing}), nothing sent`);
}

/* the pictures of the newest reply, and its text */
export function lastResult(chat) {
  return chat.cdp.eval(`(() => { const r = [...document.querySelectorAll('model-response')].pop();
    if(!r) return { replies: 0, images: [], text: '' };
    return { replies: document.querySelectorAll('model-response').length, text: r.querySelector('message-content')?.innerText.trim() ?? '',
      images: [...r.querySelectorAll('img')].filter(i => i.complete && i.naturalWidth >= 400).map(i => ({ src: i.src, width: i.naturalWidth, height: i.naturalHeight })) }; })()`);
}

/* types `prompt` into a fresh chat with the image tool and sends it once, with the pictures `refs`
   ({ name, mime, b64 }) attached. `onChat(url)` as soon as the chat has an address, so a later failure does not lose it */
export async function generate(chat, prompt, { refs = [], timeout = 600, onChat, onSent } = {}) {
  const squash = t => t.replace(/\s+/g, '');
  await chat.waitInput();
  await selectImageTool(chat);
  if(await chat.hasDraft()) await takeDraft(chat);
  try {
    await type(chat, prompt, refs, squash);
  } finally {
    await putBack(chat);
  }
  onSent?.();
  return waitImage(chat, 0, { timeout, onChat });
}

/* the part of generate() that uses the prompt box */
async function type(chat, prompt, refs, squash) {
  if(refs.length) await chat.attach(refs);
  const input = JSON.stringify(chat.site.input);
  await chat.cdp.eval(`[...document.querySelectorAll(${input})].find(e => e.offsetParent).focus()`);
  await chat.cdp.send('Input.insertText', { text: prompt });
  await sleep(1000);
  const typed = await chat.inputText();
  if(squash(typed) != squash(prompt) || !(await chat.cdp.eval(TAG))) {
    await chat.clearInput();
    throw new SiteRefusal('not_accepted', 'the prompt box does not hold the prompt and the image tag, nothing sent');
  }
  for(const type of ['keyDown', 'keyUp'])
    await chat.cdp.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: type == 'keyDown' ? '\r' : undefined });
  log('image', 'sent', { chars: prompt.length });
}

/* waits for reply number `before`+1 to show a picture */
export async function waitImage(chat, before, { timeout = 600, onChat } = {}) {
  let url = null,
    text = '',
    since = Date.now();
  for(const end = Date.now() + timeout * 1000; Date.now() < end; await sleep(2000)) {
    const href = await chat.cdp.eval('location.href');
    if(!url && /\/app\/[0-9a-f]+/.test(href)) onChat?.((url = href));
    const r = await lastResult(chat);
    if(r.replies > before && r.images.length) return { url: url ?? href, ...r };
    const limit = await chat.limitNotice();
    if(limit) throw limit;
    if(r.text != text) (text = r.text), (since = Date.now());
    /* words and no picture for this long: a refusal, or a used up quota */
    else if(text && r.replies > before && Date.now() - since > 60000) throw new SiteRefusal(/limit|quota|kontingent/i.test(text) ? 'rate_limit' : 'not_accepted', `no image, the site answered: ${text.slice(0, 500)}`, 3600);
  }
  throw new BridgeError('reply_timeout', `no image within ${timeout} s${url ? `, chat ${url}` : ''}`);
}

const MORE = `document.querySelector('mat-dialog-container top-action-menu button')`;
const DOWNLOAD = `[...document.querySelectorAll('.mat-mdc-menu-item')].find(e => e.querySelector('mat-icon[data-mat-icon-name=download]'))`;
export const tool = icon => `document.querySelector('mat-dialog-container mat-icon[data-mat-icon-name=${icon}]')?.closest('button')`;

/* what a reopened chat shows */
const SHOWN = `({ href: location.href, picture: !!document.querySelector('model-response button.image-button') })`;

/* waits up to `seconds` for a page expression to be true */
export async function until(chat, expression, what, seconds = 30) {
  for(const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(500)) if(await chat.cdp.eval(`!!(${expression})`).catch(() => false)) return;
  throw new BridgeError('page_changed', `${what} did not show up`);
}

export const press = (chat, expression) => chat.cdp.eval(`(${PRESS})(${expression})`);

/* opens the full screen editor of the newest picture */
export async function openEditor(chat) {
  if(await chat.cdp.eval(`!!${MORE}`)) return;
  const button = `[...document.querySelectorAll('model-response button.image-button')].pop()`;
  await until(chat, button, 'the picture of the chat', 60);
  await press(chat, button);
  await until(chat, MORE, 'the image editor');
  await newestVersion(chat);
}

/* a reopened editor shows the picture as the chat has it, edits made in it are its redo history which
   loads a moment later. Goes to the last one */
export async function newestVersion(chat, { wait = 5000, interval = 500 } = {}) {
  const redo = () => chat.cdp.eval(`${tool('redo')}?.disabled === false`);
  for(const end = Date.now() + wait; !(await redo()); await sleep(interval)) if(Date.now() >= end) return;
  do {
    const before = await chat.cdp.eval(PICTURE);
    await press(chat, tool('redo'));
    await waitEdit(chat, before, { timeout: 60, interval });
  } while(await redo());
}

/* saves the editor's picture through the page's own download button into `dir`, returns the file name */
export async function download(chat, dir) {
  await openEditor(chat);
  await chat.cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir });
  try {
    await press(chat, MORE);
    await until(chat, DOWNLOAD, 'the download item');
    await chat.cdp.eval(`(${DOWNLOAD}).click()`);
    for(let i = 0; i < 180; i++) {
      await sleep(500);
      const names = readdir(dir)[0].filter(n => n[0] != '.');
      if(names.length && !names.some(n => n.endsWith('.crdownload'))) return names[0];
    }
    throw new BridgeError('reply_timeout', 'the download did not finish');
  } finally {
    await chat.cdp.send('Page.setDownloadBehavior', { behavior: 'default' }).catch(() => {});
  }
}

/* where the point (fx, fy), fractions of a rectangle, lies on it as drawn in perspective with the corners
   `quad` [x1, y1, ... x4, y4]: top left, top right, bottom right, bottom left */
export function project([x0, y0, x1, y1, x2, y2, x3, y3], fx, fy) {
  const sx = x0 - x1 + x2 - x3,
    sy = y0 - y1 + y2 - y3,
    d = (x1 - x2) * (y3 - y2) - (x3 - x2) * (y1 - y2),
    g = (sx * (y3 - y2) - (x3 - x2) * sy) / d,
    h = ((x1 - x2) * sy - sx * (y1 - y2)) / d,
    w = g * fx + h * fy + 1;
  return [((x1 - x0 + g * x1) * fx + (x3 - x0 + h * x3) * fy + x0) / w, ((y1 - y0 + g * y1) * fx + (y3 - y0 + h * y3) * fy + y0) / w];
}

/* the corners of the lasso canvas in the viewport, and its size before the perspective */
async function maskCanvas(chat) {
  const { root } = await chat.cdp.send('DOM.getDocument', {});
  const { nodeId } = await chat.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'canvas.mask-canvas' });
  const { quads } = await chat.cdp.send('DOM.getContentQuads', { nodeId });
  return { quad: quads[0], size: await chat.cdp.eval(`(c => [c.offsetWidth, c.offsetHeight])(document.querySelector('canvas.mask-canvas'))`) };
}

/* draws a closed lasso around `region` [x, y, w, h], fractions of the picture */
export async function lasso(chat, [x, y, w, h]) {
  await press(chat, tool('lasso_select'));
  await until(chat, `document.querySelector('canvas.mask-canvas')`, 'the selection canvas');
  /* a lasso drawn while the picture is still analysed is lost: the list of found objects ends that */
  await until(chat, `document.querySelector('mat-dialog-container mat-icon[data-mat-icon-name=chevron_right]')`, 'the list of objects', 90);
  await sleep(1500);
  const { quad, size } = await maskCanvas(chat);
  const at = (fx, fy) => project(quad, fx, fy);
  const corners = [at(x, y), at(x + w, y), at(x + w, y + h), at(x, y + h), at(x, y)];
  /* chat.mouse() lets the button go while it moves, a lasso needs it held */
  const drag = (type, [px, py]) => chat.cdp.send('Input.dispatchMouseEvent', { type, x: px, y: py, button: 'left', buttons: type == 'mouseReleased' ? 0 : 1, clickCount: 1 });
  await drag('mousePressed', corners[0]);
  for(let i = 1; i < corners.length; i++)
    for(let step = 1; step <= 8; step++) await drag('mouseMoved', corners[i - 1].map((v, k) => v + ((corners[i][k] - v) * step) / 8));
  await drag('mouseReleased', corners[4]);
  return { x: x * size[0], y: y * size[1], width: w * size[0], height: h * size[1], canvas: size };
}

/* puts reference pictures beside the editor's prompt, each one shows as a chip there */
async function attachEditor(chat, refs) {
  const chips = `document.querySelectorAll('mat-dialog-container .input-bar-reference-image-chip').length`;
  const had = await chat.cdp.eval(chips);
  const put = await chat.cdp.eval(`(() => { const i = document.querySelector('mat-dialog-container input[type=file]'); if(!i) return false;
    const dt = new DataTransfer();
    for(const f of ${JSON.stringify(refs)}) dt.items.add(new File([Uint8Array.from(atob(f.b64), c => c.charCodeAt(0))], f.name, { type: f.mime }));
    i.files = dt.files;
    for(const t of ['input', 'change']) i.dispatchEvent(new Event(t, { bubbles: true }));
    return true; })()`);
  if(!put) throw new BridgeError('page_changed', 'the editor has no file input for reference images');
  await until(chat, `${chips} >= ${had + refs.length}`, 'the reference images in the editor', 90);
}

/* the source of the editor's picture once it is loaded, else empty */
const PICTURE = `[...document.querySelectorAll('mat-dialog-container img.generated-image')].filter(i => i.complete && i.naturalWidth).map(i => i.src).join()`;

/* waits until the editor shows another picture than `before` and keeps it, its loading-overlay elements
   stay in the page after an edit and say nothing */
export async function waitEdit(chat, before, { timeout = 600, interval = 3000 } = {}) {
  let last = before;
  for(const end = Date.now() + timeout * 1000; Date.now() < end; ) {
    await sleep(interval);
    const limit = await chat.limitNotice();
    if(limit) throw limit;
    const now = await chat.cdp.eval(PICTURE);
    if(now && now != before && now == last) return;
    last = now;
  }
  throw new BridgeError('reply_timeout', `no edited image within ${timeout} s`);
}

/* re-prompts the picture open in the editor, all of it or `region`, with the pictures `refs` beside the prompt,
   and waits for the new one */
export async function edit(chat, prompt, { region = null, select = null, refs = [], timeout = 600, onSent } = {}) {
  await openEditor(chat);
  /* `select` picks one of the editor's objects instead, see image-objects.js */
  if(select) await select(chat);
  const lassoed = region && !select ? await lasso(chat, region) : null;
  const field = `[...document.querySelectorAll('mat-dialog-container textarea[data-test-id=input-bar-text-input]')].find(e => e.getClientRects().length)`;
  await until(chat, field, 'the prompt field of the editor');
  if(refs.length) await attachEditor(chat, refs);
  /* selected, so that a left over draft of this tab is replaced */
  await chat.cdp.eval(`(e => { e.focus(); e.select(); })(${field})`);
  await chat.cdp.send('Input.insertText', { text: prompt });
  await sleep(1000);
  if((await chat.cdp.eval(`(${field}).value`)).replace(/\s+/g, '') != prompt.replace(/\s+/g, '')) throw new SiteRefusal('not_accepted', 'the editor does not hold the whole prompt, nothing sent');
  const before = await chat.cdp.eval(PICTURE);
  const send = `(() => { let e = ${field}; for(let i = 0; i < 6 && e; i++, e = e.parentElement) { const b = e.querySelector('mat-icon[data-mat-icon-name=arrow_upward]')?.closest('button'); if(b) return b; } })()`;
  await until(chat, `${send}?.disabled === false`, 'the send button of the editor', 10);
  await chat.cdp.eval(`${send}.click()`);
  log('image', 'edit sent', { chars: prompt.length, region: region?.join(), refs: refs.length });
  onSent?.({ lassoed });
  return waitEdit(chat, before, { timeout });
}

/* OUT without its image extension */
const stem = out => out.replace(/\.(jpe?g|png|webp)$/i, '');
const exists = path => !stat(path)[1];
const taken = base => ['.jpeg', '.jpg', '.png', '.webp'].some(ext => exists(base + ext));

/* the first of base, base-2, ... that `used` does not claim */
export function freeName(base, used) {
  let name = base;
  for(let n = 2; used(name); n++) name = `${base}-${n}`;
  return name;
}

export function readRecord(out) {
  const path = stem(out) + '.json',
    text = loadFile(path);
  if(text === null) throw new Error(`no record ${path}, was this image made by chat-bridge image?`);
  return { path, record: JSON.parse(text) };
}

/* { mime, ext } by the first bytes, null if it is not a picture the page takes */
export function imageType(buf) {
  const b = new Uint8Array(buf, 0, Math.min(12, buf.byteLength));
  const at = (i, s) => [...s].every((c, n) => b[i + n] == c.charCodeAt(0));
  if(b[0] == 0xff && b[1] == 0xd8 && b[2] == 0xff) return { mime: 'image/jpeg', ext: '.jpeg' };
  if(at(1, 'PNG') && b[0] == 0x89) return { mime: 'image/png', ext: '.png' };
  if(at(0, 'RIFF') && at(8, 'WEBP')) return { mime: 'image/webp', ext: '.webp' };
  return null;
}

/* reference files as { name, mime, b64 }, within the attachment limits */
export function loadRefs(paths) {
  if(paths.length > MAX_FILES) throw new Error(`${paths.length} reference images, at most ${MAX_FILES}`);
  let bytes = 0;
  return paths.map(path => {
    const buf = readBytes(path),
      type = buf && imageType(buf);
    if(!type) throw new Error(`${path}: cannot read it as a jpeg, png or webp image`);
    if((bytes += buf.byteLength) > MAX_BYTES) throw new Error(`reference images exceed ${MAX_BYTES >> 20} MB`);
    return { name: path.slice(path.lastIndexOf('/') + 1), mime: type.mime, b64: toBase64(buf) };
  });
}

/* a version's file as written; a relative one that is not there lies beside its record */
export function versionFile(recordPath, file) {
  return file[0] == '/' || exists(file) ? file : recordPath.slice(0, recordPath.lastIndexOf('/') + 1) + file.slice(file.lastIndexOf('/') + 1);
}

function writeRecord(path, record) {
  const f = open(path, 'w');
  if(!f) throw new Error(`cannot write ${path}`);
  f.puts(JSON.stringify(record, null, 2) + '\n');
  f.close();
}

/* downloads into a directory beside the target, then moves the file to a name not taken */
async function save(chat, base) {
  const dir = `${base}.download-${Date.now()}`;
  if(mkdir(dir)) throw new Error(`cannot create ${dir}`);
  const name = await download(chat, realpath(dir)[0]);
  const ext = /\.\w+$/.exec(name)?.[0].toLowerCase() ?? '.jpeg';
  const file = freeName(base, b => exists(b + ext)) + ext;
  if(rename(`${dir}/${name}`, file)) throw new Error(`cannot move the download to ${file}`);
  remove(dir);
  return realpath(file)[0];
}

export async function goTo(chat, url, { wait = 60000, interval = 500 } = {}) {
  await chat.cdp.send('Page.navigate', { url });
  await sleep(interval);
  await chat.waitInput();
  /* an account that does not have the chat gets the home page, without saying so */
  for(const end = Date.now() + wait; ; await sleep(interval)) {
    const r = await chat.cdp.eval(SHOWN);
    if(chatKey(r.href) != chatKey(url)) break;
    if(r.picture) return;
    if(Date.now() >= end) break;
  }
  throw new BridgeError('chat_not_found', `${url} does not open with its picture on the signed-in Google account, nothing sent`);
}

/* runs `job(op)` as a journalled operation, a failure is noted with its message */
async function journalled(fields, job) {
  const op = begin(fields);
  try {
    return await job(op);
  } catch(e) {
    note(op.id, { status: 'failed', error: e.message, code: e.code ?? e.kind ?? null });
    throw e;
  }
}

/* a new picture as BASE.<ext> with its record BASE.json. Returns { file, url }. `from` { image, version } and
   `mask` go into the journal */
export function makeImage(chat, { base, prompt, refs = [], timeout, from = null, mask = null }) {
  return journalled({ op: 'generate', image: null, parent: from, prompt, region: null, refs, mask }, async op => {
    const path = base + '.json',
      record = { site: 'gemini', url: null, versions: [] };
    /* claimed as soon as the chat has an address: a picture that fails to download is still known */
    const onChat = url => {
      writeRecord(path, Object.assign(record, { url, prompt }));
      if(url) (claim({ site: record.site, url, prompt, sidecar: path }), note(op.id, { image: chatKey(url) }));
    };
    const made = await generate(chat, prompt, { refs, timeout, onChat, onSent: () => note(op.id, { status: 'sent' }) });
    onChat(made.url);
    const file = await save(chat, base);
    record.versions.push({ file, prompt, ...(refs.length ? { refs: refs.map(r => r.name) } : {}), date: new Date().toISOString() });
    writeRecord(path, record);
    const entry = keep({ site: record.site, url: made.url, sidecar: path, file, prompt, refs, op: op.id });
    note(op.id, { status: 'done', version: entry.versions.length });
    return { file, url: made.url };
  });
}

/* the newest picture of a record's chat, re-prompted first when there is a `prompt`, saved as BASE.<ext> or the
   next free name. Returns { file, url } */
export function reviseImage(chat, { path, record, base, prompt = null, region = null, select = null, object = null, refs = [], timeout, mask = null }) {
  const entry = claim({ site: record.site, url: record.url, prompt: record.prompt, sidecar: exists(path) ? path : null });
  const kind = prompt === null ? 'refetch' : region ? 'region-edit' : 'edit';
  return journalled({ op: kind, image: chatKey(record.url), parent: entry.versions.length || null, prompt, region, ...(object ? { object } : {}), refs: prompt !== null ? refs : [], mask }, async op => {
    await goTo(chat, record.url);
    if(prompt !== null) await edit(chat, prompt, { region, select, refs, timeout, onSent: info => note(op.id, { status: 'sent', ...info }) });
    const file = await save(chat, base);
    record.versions.push({ file, date: new Date().toISOString(), ...(prompt !== null ? { prompt, region, ...(refs.length ? { refs: refs.map(r => r.name) } : {}) } : {}) });
    writeRecord(path, record);
    const now = keep({ site: record.site, url: record.url, sidecar: path, file, prompt, region, refs: prompt !== null ? refs : [], op: op.id });
    note(op.id, { status: 'done', version: now.versions.length });
    return { file, url: record.url };
  });
}

/* the three commands: `chat` is a fresh tab on the site. Each returns the file written */
export async function imageCommand(chat, cmd, { prompt, out, region, refs, timeout }) {
  if(cmd == 'image') {
    const base = freeName(stem(out), b => taken(b) || exists(b + '.json'));
    return (await makeImage(chat, { base, prompt, refs, timeout })).file;
  }
  return (await reviseImage(chat, { ...readRecord(out), base: stem(out), prompt: cmd == 'image-edit' ? prompt : null, region, refs, timeout })).file;
}

/* "X,Y,W,H" in fractions of the picture */
export function parseRegion(text) {
  const r = text.split(',').map(Number);
  if(r.length != 4 || r.some(v => !(v >= 0 && v <= 1)) || !r[2] || !r[3] || r[0] + r[2] > 1 || r[1] + r[3] > 1) throw new Error(`--region ${text}: want X,Y,W,H in fractions 0..1 of the image`);
  return r;
}

/* what a command line asks for: { cmd, promptFile, out, region, refs }, `words` without the options,
   `ref` a comma list of files */
export function imageRequest([cmd, ...args], region = null, ref = null) {
  const takes = { image: 2, 'image-get': 1, 'image-edit': 2 }[cmd];
  if(!takes) throw new Error(`unknown command ${cmd}`);
  if(args.length != takes) throw new Error(`usage: ${cmd} ${takes == 2 ? 'PROMPT-FILE ' : ''}OUT`);
  if(region && cmd != 'image-edit') throw new Error('--region is for image-edit');
  if(ref && takes < 2) throw new Error('--ref is for image and image-edit');
  return { cmd, promptFile: takes == 2 ? args[0] : null, out: args[takes - 1], region: region ? parseRegion(region) : null, refs: ref ? ref.split(',').filter(Boolean) : [] };
}

/* the command line's image commands, in this process and a tab of its own: a running serve has no part in them.
   Prints the file written; the tab stays open after a failure, to be looked at */
export async function runImageCommand(o, bridge, site) {
  const { cmd, promptFile, out, region, refs } = imageRequest(o.rest, o.region, o.ref);
  const prompt = promptFile === null ? null : loadFile(promptFile)?.trim();
  if(promptFile !== null && !prompt) throw new Error(`cannot read a prompt from ${promptFile}`);
  const loaded = loadRefs(refs);
  const tab = await openTab(bridge, site);
  console.log(await imageCommand(tab.chat, cmd, { prompt, out, region, refs: loaded, timeout: o.given.has('timeout') ? o.timeout : 600 }));
  await tab.close();
}
