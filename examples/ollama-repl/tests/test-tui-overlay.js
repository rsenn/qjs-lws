/* test-tui-overlay.js: a box drawn over the transcript (Tui.setOverlay) is painted at its cell, stays on top while
   output goes on, and is wiped by drawing the history again when it moves or goes */
import { loadFile, open } from 'std';
import { Tui } from '../lib/tui/tui.js';

const check = (what, ok) => {
  if(!ok) throw new Error(`test-tui-overlay: ${what}`);
};

const path = `${process.env.TMPDIR ?? '/tmp'}/ollama-repl-test-overlay-${Date.now()}.out`;
const out = open(path, 'w');
const tui = new Tui({ status: () => 'status', out, mouse: false });
tui.start();

/* what has been written since the last call */
let seen = 0;
const fresh = () => {
  out.flush();
  const all = loadFile(path);
  const s = all.slice(seen);
  seen = all.length;
  return s;
};
fresh();

tui.write('first line\nsecond line\n');
fresh();

const box = { lines: ['+--+', '|ab|', '+--+'], x: 5, y: 2 };
tui.setOverlay(box);
let s = fresh();
check('painted at its cell', s.includes('\x1b[2;5H+--+') && s.includes('\x1b[3;5H|ab|') && s.includes('\x1b[4;5H+--+'));
check('the box is held', tui.overlay.x === 5 && tui.overlay.lines.length === 3);

tui.write('more output\n');
s = fresh();
check('painted again after output', s.includes('\x1b[3;5H|ab|'));

tui.setOverlay({ ...box, y: 3 });
s = fresh();
check('moving redraws the history first', s.indexOf('first line') >= 0 && s.indexOf('first line') < s.indexOf('\x1b[3;5H+--+'));

tui.setOverlay(null);
s = fresh();
check('removing redraws the history, no box', s.includes('first line') && !s.includes('+--+') && tui.overlay === null);

tui.write('after\n');
check('no box after it is gone', !fresh().includes('+--+'));

/* a resize drops the box and draws the history again over where it was */
tui.setOverlay(box);
fresh();
tui.resize();
s = fresh();
check('resize drops the box and redraws the history', tui.overlay === null && s.includes('first line'));

tui.close();
console.log('test-tui-overlay: ok');
