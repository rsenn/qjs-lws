/**
 * image-objects: the objects the Select panel of gemini's image editor finds in a picture - read them, keep them
 * per version, select one again. See doc/IMAGES.md, "Objects of the Select panel".
 */
import { sleep } from './chat.js';
import { BridgeError } from './errors.js';
import { openEditor, press, tool, until } from './images.js';
import { entryDir, imageDir, writeBytes } from './image-store.js';
import { loadFile, open } from 'std';

const PANEL = `document.querySelector('mat-dialog-container editing-sub-panel')`;
const CARDS = `[...(${PANEL}?.querySelectorAll('.option-card') ?? [])]`;
const DETAIL = `document.querySelector('mat-dialog-container .object-detail-container')`;
const BACK = `document.querySelector('[data-test-id=object-detail-back-button] button')`;

/* the part [x, y, w, h] of the picture a thumbnail shows, fractions of it. `box` is the thumbnail, `size` and
   `at` the whole picture inside it, `transform` its css matrix with the origin at its top left */
export function cropOf({ box, size, at, transform }) {
  const m = /matrix\(([^)]*)\)/.exec(transform ?? ''),
    [a, , , d, e, f] = m ? m[1].split(',').map(Number) : [1, 0, 0, 1, 0, 0];
  const span = (from, scale, length, shown) => {
    const full = scale * length,
      lo = Math.max(0, -from / full),
      hi = Math.min(1, (shown - from) / full);
    return [lo, hi - lo];
  };
  const [x, w] = span(at[0] + e, a, size[0], box[0]),
    [y, h] = span(at[1] + f, d, size[1], box[1]);
  return [x, y, w, h].map(v => Math.round(v * 1e4) / 1e4);
}

/* the connected patches of an RGBA picture's opaque pixels, biggest first, as { x, y, area } with x, y in
   fractions. Runs in the page too */
export function blobs(data, width, height) {
  const seen = new Uint8Array(width * height),
    out = [];
  const solid = i => !seen[i] && data[i * 4 + 3] > 128;
  for(let start = 0; start < width * height; start++) {
    if(!solid(start)) continue;
    const todo = [start];
    let area = 0,
      sx = 0,
      sy = 0;
    seen[start] = 1;
    while(todo.length) {
      const i = todo.pop(),
        x = i % width,
        y = (i - x) / width;
      area++;
      sx += x;
      sy += y;
      for(const j of [x > 0 ? i - 1 : -1, x < width - 1 ? i + 1 : -1, i - width, i + width])
        if(j >= 0 && j < width * height && solid(j)) (seen[j] = 1), todo.push(j);
    }
    out.push({ x: (sx / area + 0.5) / width, y: (sy / area + 0.5) / height, area });
  }
  return out.sort((a, b) => b.area - a.area);
}

/* shared area of two [x, y, w, h] over the area both cover */
export function overlap(a, b) {
  const side = k => Math.max(0, Math.min(a[k] + a[k + 2], b[k] + b[k + 2]) - Math.max(a[k], b[k]));
  const both = side(0) * side(1);
  return both ? both / (a[2] * a[3] + b[2] * b[3] - both) : 0;
}

/* the index in `found` of the object kept as `wanted`: the focus squares overlap most, then the same label. -1
   if none covers the same place */
export function matchObject(wanted, found) {
  let best = -1,
    most = 0.5;
  found.forEach((o, i) => {
    const score = overlap(wanted.focus, o.focus) + (o.label == wanted.label ? 0.01 : 0);
    if(score > most) (best = i), (most = score);
  });
  return best;
}

const ITEMS = `${CARDS}.map(e => { const i = e.querySelector('.option-thumbnail-img'), box = e.querySelector('.option-thumbnail');
  return { page_id: e.querySelector('[data-test-id^=object-detection-]')?.dataset.testId.slice(17), label: e.querySelector('.option-label')?.textContent.trim(),
    description: e.querySelector('.option-description')?.textContent.trim(), palette: [...e.querySelectorAll('.color-dot')].map(d => d.style.backgroundColor),
    thumb: i && { box: [box.offsetWidth, box.offsetHeight], size: [i.offsetWidth, i.offsetHeight], at: [i.offsetLeft, i.offsetTop], transform: getComputedStyle(i).transform } }; })`;

/* the objects arrive one after another: waits until their number holds for `quiet` ms */
export async function settled(chat, { quiet = 6000, interval = 1000, limit = 90000 } = {}) {
  let count = 0,
    since = Date.now();
  for(const end = Date.now() + limit; Date.now() < end; await sleep(interval)) {
    const now = await chat.cdp.eval(`${CARDS}.length`);
    if(now != count) (count = now), (since = Date.now());
    else if(count && Date.now() - since >= quiet) return count;
  }
  if(count) return count;
  throw new BridgeError('page_changed', 'the list of objects did not show up');
}

/* the biggest of `found` that lies in the square `focus`, as [x, y]; null if none does */
export function orbIn(found, focus) {
  const orb = found.filter(o => !focus || (o.x >= focus[0] && o.x <= focus[0] + focus[2] && o.y >= focus[1] && o.y <= focus[1] + focus[3])).sort((a, b) => b.area - a.area)[0];
  return orb ? [orb.x, orb.y].map(v => Math.round(v * 1e4) / 1e4) : null;
}

/* the Select panel with its list, the items of it */
async function panel(chat) {
  await openEditor(chat);
  if(!(await chat.cdp.eval(`!!${CARDS}.length`))) await press(chat, tool('lasso_select'));
  await settled(chat);
  return (await chat.cdp.eval(ITEMS)).map(({ thumb, ...o }) => ({ ...o, focus: thumb ? cropOf(thumb) : null }));
}

/* opens item `i`, the panel then holds its prompt field */
async function openItem(chat, i) {
  await press(chat, `${CARDS}[${i}].querySelector('button')`);
  await until(chat, DETAIL, 'the object in the panel');
}

/* the objects of the picture open in the chat's editor, with `point` (the orb) and `thumbnail` (base64 jpeg).
   Nothing is typed or sent */
export async function readObjects(chat) {
  const items = await panel(chat);
  for(const [i, o] of items.entries()) {
    await openItem(chat, i);
    await sleep(1500);
    const found = await chat.cdp.eval(`(() => { const c = document.querySelector('mat-dialog-container canvas.mask-canvas');
      return (${blobs})(c.getContext('2d').getImageData(0, 0, c.width, c.height).data, c.width, c.height); })()`);
    o.point = orbIn(found, o.focus);
    await press(chat, BACK);
    await until(chat, `!${DETAIL} && ${CARDS}.length >= ${items.length}`, 'the list of objects again');
    if(o.focus)
      o.thumbnail = await chat.cdp.eval(`(() => { const i = [...document.querySelectorAll('mat-dialog-container img.generated-image')].pop(), c = document.createElement('canvas');
        const [x, y, w, h] = ${JSON.stringify(o.focus)}; c.width = c.height = 144;
        c.getContext('2d').drawImage(i, x * i.naturalWidth, y * i.naturalHeight, w * i.naturalWidth, h * i.naturalHeight, 0, 0, 144, 144);
        return c.toDataURL('image/jpeg', 0.9).split(',')[1]; })()`);
  }
  return items;
}

/* opens the object kept as `wanted` in the editor, ready for a prompt */
export async function selectObject(chat, wanted) {
  const items = await panel(chat),
    i = matchObject(wanted, items);
  if(i < 0) throw new BridgeError('page_changed', `the editor no longer finds the object "${wanted.label}", read the objects again`);
  await openItem(chat, i);
}

const listPath = (id, n, dir) => `${entryDir(id, dir)}/v${n}.objects.json`;

/* the list kept for version `n` of image `id`, null if it was never read */
export function loadObjects(id, n, dir = imageDir()) {
  const text = loadFile(listPath(id, n, dir));
  return text === null ? null : JSON.parse(text);
}

/* keeps what readObjects() found. Ids come from the page's ids, new with every reading, so that an old id
   never names another object */
export function saveObjects(id, n, found, dir = imageDir()) {
  const list = {
    read: new Date().toISOString(),
    objects: found.map(({ thumbnail, page_id, ...o }, i) => {
      const obj = page_id?.slice(0, 8) || `o${i + 1}`,
        file = thumbnail ? `v${n}.${obj}.jpg` : null;
      if(file) writeBytes(`${entryDir(id, dir)}/${file}`, Uint8Array.from(atob(thumbnail), c => c.charCodeAt(0)).buffer);
      return { id: obj, ...o, ...(file ? { thumbnail: file } : {}) };
    }),
  };
  const f = open(listPath(id, n, dir), 'w');
  if(!f) throw new Error(`cannot write ${listPath(id, n, dir)}`);
  f.puts(JSON.stringify(list, null, 2) + '\n');
  f.close();
  return list;
}
