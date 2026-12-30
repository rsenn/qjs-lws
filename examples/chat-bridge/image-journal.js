/**
 * image-journal: one file per image operation, written before the page is touched, and what a picture's bytes
 * say about it. See doc/IMAGES.md, "Journal, queries and surgical edits".
 */
import { loadFile, open } from 'std';
import { readdir } from 'os';
import { crypto } from 'lws';
import { imageDir, makeDirs, writeBytes } from './image-store.js';

export const sha256 = buf => [...new Uint8Array(crypto.digest('sha256', buf))].map(x => x.toString(16).padStart(2, '0')).join('');

/* { width, height } of a png, jpeg or webp, null if it does not say */
export function imageSize(buf) {
  const v = new DataView(buf),
    n = buf.byteLength;
  const tag = i => String.fromCharCode(...new Uint8Array(buf, i, 4));
  if(n >= 24 && v.getUint32(0) == 0x89504e47) return { width: v.getUint32(16), height: v.getUint32(20) };
  if(n >= 30 && tag(0) == 'RIFF' && tag(8) == 'WEBP') {
    if(tag(12) == 'VP8X') return { width: (v.getUint32(24, true) & 0xffffff) + 1, height: (v.getUint32(26, true) >>> 8) + 1 };
    if(tag(12) == 'VP8L') return { width: (v.getUint32(21, true) & 0x3fff) + 1, height: ((v.getUint32(21, true) >>> 14) & 0x3fff) + 1 };
    return { width: v.getUint16(26, true) & 0x3fff, height: v.getUint16(28, true) & 0x3fff };
  }
  if(n < 4 || v.getUint16(0) != 0xffd8) return null;
  for(let i = 2; i + 9 < n && v.getUint8(i) == 0xff; i += 2 + v.getUint16(i + 2)) {
    const m = v.getUint8(i + 1);
    /* a start of frame, not the huffman, arithmetic or extension markers among them */
    if(m >= 0xc0 && m <= 0xcf && m != 0xc4 && m != 0xc8 && m != 0xcc) return { width: v.getUint16(i + 7), height: v.getUint16(i + 5) };
  }
  return null;
}

const opPath = (id, dir) => `${dir}/ops/${id}.json`;

function store(op, dir) {
  const f = open(opPath(op.id, dir), 'w');
  if(!f) throw new Error(`cannot write ${opPath(op.id, dir)}`);
  f.puts(JSON.stringify(op, null, 2) + '\n');
  f.close();
  return op;
}

let count = 0;

/* a new operation, `refs` [{ name, b64 }] and `mask` (base64 PNG) are copied beside it */
export function begin({ refs = [], mask = null, ...fields }, dir = imageDir()) {
  const id = `op-${Date.now()}-${++count}-${Math.floor(Math.random() * 1e6)}`;
  makeDirs(`${dir}/ops`);
  const put = (name, b64) => (writeBytes(`${dir}/ops/${name}`, Uint8Array.from(atob(b64), c => c.charCodeAt(0)).buffer), name);
  return store(
    {
      id,
      ...fields,
      refs: refs.map((r, i) => put(`${id}.ref${i + 1}-${r.name.replace(/[^\w.-]/g, '_')}`, r.b64)),
      mask: mask ? put(`${id}.mask.png`, mask) : null,
      status: 'pending',
      started: new Date().toISOString(),
    },
    dir,
  );
}

export const readOp = (id, dir = imageDir()) => JSON.parse(loadFile(opPath(id, dir)) ?? 'null');

export function note(id, patch, dir = imageDir()) {
  const op = readOp(id, dir);
  return op && store({ ...op, ...patch, ...(patch.status == 'done' || patch.status == 'failed' ? { finished: new Date().toISOString() } : {}) }, dir);
}

/* every operation, oldest first */
export function operations(dir = imageDir()) {
  return readdir(`${dir}/ops`)[0]
    .filter(n => n.startsWith('op-') && n.endsWith('.json') && !n.includes('.ref'))
    .map(n => readOp(n.slice(0, -5), dir))
    .filter(Boolean)
    .sort((a, b) => a.started.localeCompare(b.started) || a.id.localeCompare(b.id));
}
