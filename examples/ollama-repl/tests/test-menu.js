/* test-menu.js: the context menu's pure functions (lib/tui/menu.js): model, box, placing, hit testing, keys */
import { stringWidth, stripAnsi } from 'terminal';
import { menuItems } from '../lib/tui/keys-help.js';
import { availableItems, drawBox, firstEnabled, menuHit, menuKey, menuLines, menuModel, placeMenu } from '../lib/tui/menu.js';

const check = (what, ok) => {
  if(!ok) throw new Error(`test-menu: ${what}`);
};

const items = [
  { label: 'Cancel the request', shortcut: 'Esc', group: 'a', when: 'running' },
  { label: 'Clear the transcript', shortcut: 'C-l', group: 'a' },
  { label: 'Quit', group: 'b', run: '/quit' },
  { label: 'Theme editor', group: 'b' },
];

/* the model: a separator where the group changes, hotkeys unique and taken from the labels */
const model = menuModel(availableItems(items, { running: false }));
check('items', model.items.length === 4 && model.items.map(i => i.index).join() === '0,1,2,3');
check('separator between groups', model.rows.map(r => (r.separator ? '-' : 'i')).join('') === 'ii-ii');
check('hotkeys', model.items.map(i => i.hotkey).join() === 'c,t,q,e' && new Set(model.items.map(i => i.hotkey)).size === 4);
check('disabled while idle', model.items[0].disabled && !model.items[1].disabled && firstEnabled(model) === 1);
check('enabled while running', !menuModel(availableItems(items, { running: true })).items[0].disabled);
check('the action is passed through', model.items[2].run === '/quit');

/* the box: every line the same width, one line per row plus the border, a title in the top line */
const box = menuLines(model, { cursor: 1, title: 'menu' });
check('size', box.height === 7 && box.lines.length === 7 && box.rows.join() === '-1,0,1,-1,2,3,-1');
check('equal widths', box.lines.every(l => stringWidth(stripAnsi(l)) === box.width));
check('title and shortcut', stripAnsi(box.lines[0]).includes(' menu ') && stripAnsi(box.lines[1]).includes('(Esc)') && stripAnsi(box.lines[2]).includes('(C-l)'));
check('cursor row is painted', box.lines[2] !== menuLines(model, { cursor: 3 }).lines[2]);
check('a disabled item is never the selected look', menuLines(model, { cursor: 0 }).lines[1] === menuLines(model, { cursor: 3 }).lines[1]);
const narrow = menuLines(model, { maxWidth: 20 });
check('maxWidth', narrow.width <= 20 && narrow.lines.every(l => stringWidth(stripAnsi(l)) === narrow.width));

/* a menu taller than the room shows a window that follows the cursor, with an arrow where rows are hidden */
const tall = menuModel(Array.from({ length: 12 }, (_, i) => ({ label: `Item number ${i}`, group: i < 6 ? 'a' : 'b' })));
const w0 = menuLines(tall, { cursor: 0, maxHeight: 8 });
check('window height', w0.height === 8 && w0.first === 0 && w0.rows.filter(r => r >= 0).join() === '0,1,2,3,4,5'.slice(0, 11).split(',').slice(0, 6).join());
check('arrow below only', !stripAnsi(w0.lines[0]).includes('▲') && stripAnsi(w0.lines[7]).includes('▼'));
const w1 = menuLines(tall, { cursor: 11, maxHeight: 8, first: w0.first });
check('the window follows the cursor', w1.rows.includes(11) && w1.first > 0 && stripAnsi(w1.lines[0]).includes('▲') && !stripAnsi(w1.lines[7]).includes('▼'));
const w2 = menuLines(tall, { cursor: 11, maxHeight: 8, first: w1.first });
check('it stays put while the cursor is inside', w2.first === w1.first);
check('a window never makes a different width', w0.lines.every(l => stringWidth(stripAnsi(l)) === w0.width) && w1.lines.every(l => stringWidth(stripAnsi(l)) === w1.width));
check('hit test in a window', menuHit(w1, { x: 1, y: 1 }, 3, 1 + w1.rows.indexOf(11)) === 11);

/* placing and hit testing */
check('placed at the anchor', placeMenu(box, { x: 5, y: 3 }, 80, 24).x === 5 && placeMenu(box, { x: 5, y: 3 }, 80, 24).y === 3);
const p = placeMenu(box, { x: 79, y: 22 }, 80, 24);
check('moved inside the screen', p.x + box.width - 1 === 80 && p.y + box.height - 1 === 24);
check('never above the first row', placeMenu(box, { x: 1, y: 1 }, 80, 3).y === 1);
const at = { x: 10, y: 5 };
check('hit an item', menuHit(box, at, 12, 7) === 1 && menuHit(box, at, 12, 6) === 0);
check('hit a border or separator', menuHit(box, at, 12, 5) === -1 && menuHit(box, at, 12, 8) === -1 && menuHit(box, at, 10, 6) === -1);
check('outside', menuHit(box, at, 9, 6) === undefined && menuHit(box, at, 10 + box.width, 6) === undefined && menuHit(box, at, 12, 5 + box.height) === undefined);

/* keys: arrows skip disabled items and wrap, Enter chooses an enabled one, a hotkey chooses at once, Esc closes */
check('down', menuKey(model, 1, '\x1b[B').cursor === 2 && menuKey(model, 3, '\x1b[B').cursor === 1);
check('up skips the disabled item and wraps', menuKey(model, 1, '\x1b[A').cursor === 3 && menuKey(model, 2, '\x1b[A').cursor === 1);
check('other spellings of the cursor keys', menuKey(model, 1, '\x1bOB').cursor === 2 && menuKey(model, 2, '\x1bOA').cursor === 1 && menuKey(model, 3, '\x1b[1~').cursor === 1 && menuKey(model, 1, '\x1b[4~').cursor === 3 && menuKey(model, 1, '\x1bOF').cursor === 3);
check('home and end', menuKey(model, 3, '\x1b[H').cursor === 1 && menuKey(model, 1, '\x1b[F').cursor === 3);
check('enter chooses', menuKey(model, 2, '\r').action === 'choose' && menuKey(model, 2, '\r').item.run === '/quit');
check('enter on nothing', menuKey(model, -1, '\r').action === undefined);
check('hotkey chooses', menuKey(model, 1, 'q').action === 'choose' && menuKey(model, 1, 'Q').item.label === 'Quit');
check('a disabled hotkey does nothing', menuKey(model, 1, 'c').item?.label !== 'Cancel the request');
check('esc closes', menuKey(model, 1, '\x1b').action === 'close' && menuKey(model, 1, '\x03').action === 'close');
check('other keys change nothing', menuKey(model, 1, 'z').cursor === 1 && menuKey(model, 1, 'z').action === undefined);

/* all disabled */
const none = menuModel(items.map(i => ({ ...i, disabled: true })));
check('nothing to choose', firstEnabled(none) === -1 && menuKey(none, -1, '\x1b[B').cursor === -1);

/* the real items of the key table make a menu that fits a small screen */
const real = menuModel(availableItems(menuItems(), { running: false }));
const rb = menuLines(real, { cursor: firstEnabled(real), title: 'ollama-repl', maxWidth: 40 });
check('real menu', real.items.length === menuItems().length && rb.width <= 40 && rb.lines.every(l => stringWidth(stripAnsi(l)) === rb.width));
check('real hotkeys unique', new Set(real.items.map(i => i.hotkey).filter(Boolean)).size === real.items.filter(i => i.hotkey).length);

/* drawing: the cursor is saved and restored, every line goes to its own row */
const seq = drawBox(['ab', 'cd'], 7, 3);
check('drawBox', seq.startsWith('\x1b7') && seq.endsWith('\x1b8') && seq.includes('\x1b[3;7Hab') && seq.includes('\x1b[4;7Hcd'));

console.log('test-menu: ok');
