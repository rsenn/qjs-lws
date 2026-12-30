/** tests of image-objects.js, no browser: the crop, the orbs, finding an object again, the kept list */
import { blobs, cropOf, loadObjects, matchObject, orbIn, overlap, saveObjects, settled } from './image-objects.js';
import { entryDir, makeDirs, writeBytes } from './image-store.js';
import { exit, getenv, open } from 'std';

let failed = 0;
const check = (name, ok) => ok || (failed++, console.log('FAIL', name));
const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 2e-3);

/* two thumbnails of a 16:9 picture as the page crops them, values of a live editor */
const thumb = transform => ({ box: [72, 72], size: [128, 72], at: [0, 0], transform });
check('square at the centre', near(cropOf(thumb('matrix(1, 0, 0, 1, -27.997, 0)')), [0.2187, 0, 0.5625, 1]));
check('zoomed square', near(cropOf(thumb('matrix(2.79255, 0, 0, 2.79255, -114.651, -112.581)')), [0.3208, 0.5599, 0.2014, 0.3581]));
check('whole picture', near(cropOf(thumb('none')), [0, 0, 0.5625, 1]));

const w = 20,
  data = new Uint8Array(w * 10 * 4);
const dot = (x, y, size) => {
  for(let j = y; j < y + size; j++) for(let i = x; i < x + size; i++) data[(j * w + i) * 4 + 3] = 255;
};
dot(2, 2, 2);
dot(12, 4, 4);
const found = blobs(data, w, 10);
check('two orbs, biggest first', found.length == 2 && found[0].area == 16 && near([found[0].x, found[0].y], [0.7, 0.6]) && near([found[1].x, found[1].y], [0.15, 0.3]));

check('orb of an object', orbIn(found, [0, 0, 0.3, 0.5]).join() == '0.15,0.3' && orbIn(found, [0.9, 0.9, 0.1, 0.1]) === null);
check('overlap', overlap([0, 0, 1, 1], [0, 0, 1, 1]) == 1 && overlap([0, 0, 0.2, 0.2], [0.5, 0.5, 0.2, 0.2]) == 0);
const list = [{ label: 'Beam', focus: [0, 0, 0.6, 1] }, { label: 'Port', focus: [0.32, 0.56, 0.2, 0.36] }];
check('found again under a new name', matchObject({ label: 'Left Port', focus: [0.321, 0.56, 0.2, 0.358] }, list) == 1);
check('not found', matchObject({ label: 'Port', focus: [0.8, 0, 0.1, 0.1] }, list) == -1);

const dir = `${getenv('TMPDIR') ?? '/tmp'}/test-image-objects-${Date.now()}`;
makeDirs(entryDir('abc', dir));
const saved = saveObjects('abc', 2, [{ page_id: '340bbeb3-8e8e', label: 'Port', focus: list[1].focus, point: [0.4, 0.75], thumbnail: btoa('jpeg') }, { label: 'Beam', focus: null }], dir);
check('ids', saved.objects.map(o => o.id).join() == '340bbeb3,o2' && saved.objects[0].thumbnail == 'v2.340bbeb3.jpg');
check('kept', loadObjects('abc', 2, dir).objects[0].point[1] == 0.75 && loadObjects('abc', 1, dir) === null);

(async () => {
  const counts = [0, 2, 4, 5, 5, 5, 5, 5];
  let i = 0;
  const chat = { cdp: { eval: async () => counts[Math.min(i++, counts.length - 1)] } };
  check('waits for the whole list', (await settled(chat, { quiet: 30, interval: 10 })) == 5);
  console.log(failed ? `${failed} failed` : 'ok');
  exit(failed ? 1 : 0);
})();
