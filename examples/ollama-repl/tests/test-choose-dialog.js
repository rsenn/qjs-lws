/* test-choose-dialog.js: the keys, the filter and the scroll window of the choose() dialog */
import { dialogKey, pickAnswer, scrollWindow, visibleOptions } from '../lib/tui/choose-dialog.js';

const check = (what, ok) => {
  if(!ok) throw new Error(`test-choose-dialog: ${what}`);
};

const dialog = (options, extra = {}) => ({ options, plain: options.map(o => o.toLowerCase()), filter: '', filterable: false, sel: 0, ...extra });

check('a number picks that option', pickAnswer('2', 3) === 1);
check('y picks the first, anything else the last', pickAnswer('y', 3) === 0 && pickAnswer('Yes', 3) === 0 && pickAnswer('n', 3) === 2 && pickAnswer('9', 3) === 2 && pickAnswer(undefined, 3) === 2);

let d = dialog(['Yes', 'Always', 'No']);
check('down moves, wraps', dialogKey(d, '\x1b[B') === null && d.sel === 1 && (dialogKey(d, 'j'), dialogKey(d, 'j'), d.sel === 0));
check('up wraps to the end', (dialogKey(d, 'k'), d.sel === 2));
check('Enter finishes the selection', dialogKey(d, '\r').finish === 2);
check('a digit finishes', dialogKey(d, '2').finish === 1);
check('Esc Esc and Ctrl-C take the last', dialogKey(d, '\x1b\x1b').finish === 2 && dialogKey(d, '\x03').finish === 2);
check('v asks for the view only when there is one', dialogKey(d, 'v') === null && dialogKey({ ...d, view: () => {} }, 'v').view === true);

d = dialog(['alpha one', 'beta two', 'alpha three', 'none'], { filterable: true });
dialogKey(d, 'a');
dialogKey(d, 'l');
check('typing filters, the last option stays', JSON.stringify(visibleOptions(d)) === '[0,2,3]');
check('j is text while filtering', (dialogKey(d, 'j'), d.filter === 'alj' && JSON.stringify(visibleOptions(d)) === '[3]'));
dialogKey(d, '\x7f');
check('Backspace removes a char', d.filter === 'al');
check('the first Esc Esc clears, the second ends', dialogKey(d, '\x1b\x1b') === null && d.filter === '' && dialogKey(d, '\x1b\x1b').finish === 3);
dialogKey(d, 'beta');
check('Enter picks the visible one, mapped to its index', dialogKey(d, '\r').finish === 1);

d = dialog(Array.from({ length: 40 }, (_, i) => `o${i}`));
let rows = scrollWindow(d, 40, 30);
check('the window is rows - 9 high', rows === 21 && d.top === 0);
d.sel = 39;
rows = scrollWindow(d, 40, 30);
check('the window follows the selection', d.top === 19 && d.sel === 39);
dialogKey(d, '\x1b[H');
scrollWindow(d, 40, 30);
check('Home returns to the top', d.sel === 0 && d.top === 0);

console.log('test-choose-dialog: ok');
