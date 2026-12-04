/* test-tui-clip.js: a TAB in a row of the transcript or the pane is expanded, so the row cannot run past its width and wrap */
import { clip, expandTabs } from '../lib/tui/tui.js';
import { stringWidth } from 'terminal';

const check = (what, ok) => {
  if(!ok) throw new Error(`test-tui-clip: ${what}`);
};

check('no TAB: unchanged', expandTabs('plain text') === 'plain text');
check('TAB at the start is 8 cells', expandTabs('\tx') === '        x');
check('TAB after 3 cells reaches the stop', expandTabs('abc\tx') === 'abc     x');
check('an escape sequence has no width', expandTabs('\x1b[32m+\tx') === '\x1b[32m+       x');
check('two TABs', expandTabs('a\t\tb') === 'a               b');

const row = '\x1b[32m+\trepl.js (main), doc/ARCHITECTURE.md: A plain start works in the directory it was launched from\x1b[0m';
const out = clip(row, 49);
check('no TAB is left', !out.includes('\t'));
check('the clipped row fits its width', stringWidth(out.replace(/\x1b\[[0-9;]*m/g, '')) <= 49);

console.log('test-tui-clip: ok');
