/**
 * image-composite: puts the edited region of a result back onto its parent, so that all other pixels stay. The
 * pixels are handled in the page, qjs has no image codec.
 */

/* RGBA `base` with the pixel box of `over` in it, and how much of the rest `over` had changed. Runs in the page as
   well, so it stands for itself */
export function blend(base, over, width, height, [x, y, w, h]) {
  const x0 = Math.floor(x * width),
    y0 = Math.floor(y * height),
    x1 = Math.ceil((x + w) * width),
    y1 = Math.ceil((y + h) * height);
  const data = base.slice();
  let outside = 0,
    changed = 0;
  for(let j = 0; j < height; j++)
    for(let i = 0; i < width; i++) {
      const p = (j * width + i) * 4;
      if(i >= x0 && i < x1 && j >= y0 && j < y1) for(let k = 0; k < 4; k++) data[p + k] = over[p + k];
      else {
        outside++;
        if(Math.max(Math.abs(base[p] - over[p]), Math.abs(base[p + 1] - over[p + 1]), Math.abs(base[p + 2] - over[p + 2])) > 24) changed++;
      }
    }
  return { data, changed_outside: outside ? changed / outside : 0 };
}

/* `base` and `over` as base64, `region` [x, y, w, h] fractions -> { b64 (PNG, size of base), changed_outside,
   scaled (over had another size) } */
export function composite(chat, base, over, region) {
  return chat.cdp.eval(`(async () => { const load = b => createImageBitmap(new Blob([Uint8Array.from(atob(b), c => c.charCodeAt(0))]));
    const a = await load(${JSON.stringify(base)}), b = await load(${JSON.stringify(over)});
    const canvas = () => new OffscreenCanvas(a.width, a.height);
    const pixels = img => { const g = canvas().getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0, a.width, a.height); return g.getImageData(0, 0, a.width, a.height).data; };
    const r = (${blend})(pixels(a), pixels(b), a.width, a.height, ${JSON.stringify(region)});
    const out = canvas(); out.getContext('2d').putImageData(new ImageData(r.data, a.width, a.height), 0, 0);
    const bytes = new Uint8Array(await (await out.convertToBlob({ type: 'image/png' })).arrayBuffer());
    let s = ''; for(let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
    return { b64: btoa(s), changed_outside: r.changed_outside, scaled: a.width != b.width || a.height != b.height }; })()`);
}
