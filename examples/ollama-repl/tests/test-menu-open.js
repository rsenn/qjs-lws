/* test-menu-open.js: the context menu in ChatREPL: Alt-M, Ctrl-X m and a right click open it, keys and clicks choose,
   Esc and a click outside close it. Headless: the Tui draws into a file. */
import { open } from 'std';
import { stripAnsi } from 'terminal';
import { ChatREPL } from '../lib/tui/chat-repl.js';
import { Tui } from '../lib/tui/tui.js';
import { menuItems } from '../lib/tui/keys-help.js';
import { availableItems, menuModel } from '../lib/tui/menu.js';

const check = (what, ok) => {
  if(!ok) throw new Error(`test-menu-open: ${what}`);
};

const path = `${process.env.TMPDIR ?? '/tmp'}/ollama-repl-test-menu-${Date.now()}.out`;
const repl = new ChatREPL('m', () => {}, '/tmp', () => false, `${path}.hist`);
const tui = new Tui({ status: () => 'status', out: open(path, 'w'), mouse: false });
tui.start();
repl.tui = tui;

const ran = [];
repl.onImmediate = line => void ran.push(line);

const click = (b, x, y, f = 'M') => repl.handleMouse(`\x1b[<${b};${x};${y}${f}`);

/* openers */
check('closed at first', !repl.menuOpen && tui.overlay === null);
repl.handleKey('\x1bm');
check('Alt-M opens', repl.menuOpen && tui.overlay !== null);
repl.handleKey('\x1b');
check('Esc closes', !repl.menuOpen && tui.overlay === null);
repl.handleKey('\x18');
repl.handleKey('m');
check('Ctrl-X m opens', repl.menuOpen);
repl.closeMenu();
click(2, 10, 3);
check('right click opens', repl.menuOpen && tui.overlay.x === 10 && tui.overlay.y >= 1 && tui.overlay.y + tui.overlay.lines.length - 1 < tui.top);
click(2, 20, 5);
check('right click again moves it', repl.menuOpen && tui.overlay.x === 20);
click(0, 1, 1);
check('a click outside closes', !repl.menuOpen);
click(2, 10, tui.top);
check('a right click on the rule or input does not open it', !repl.menuOpen);

/* choosing: while idle the first item that can be chosen is "Quit" (cancel and send-now need a request), a hotkey runs at once */
repl.handleKey('\x1bm');
check('keys go to the menu, not the line', repl.menuOpen);
repl.handleKey('\x1b[B');
repl.handleKey('\x1b[A');
repl.handleKey('\r');
check('Enter runs the item and closes', !repl.menuOpen && ran.length === 1 && ran[0] === '/quit');

const hotkey = label => menuModel(availableItems(menuItems(), { running: false })).items.find(i => i.label === label).hotkey;
repl.handleKey('\x1bm');
repl.handleKey(hotkey('Theme editor'));
check('a hotkey runs the item', !repl.menuOpen && ran.length === 2 && ran[1] === '/theme');

/* a click on an item row */
click(2, 5, 2);
repl.handleKey('\x1b[F'); // End: the window follows to the last item
const at = tui.overlay;
let row = -1;
for(let i = 0; i < at.lines.length; i++) if(stripAnsi(at.lines[i]).includes('Keyboard shortcuts')) row = i;
check('the box holds the keys item', row > 0);
click(0, at.x + 3, at.y + row);
check('a click on an item runs it', !repl.menuOpen && ran[2] === '/keys');

/* a click on a border does nothing, the wheel is ignored while open */
click(2, 5, 2);
click(0, tui.overlay.x, tui.overlay.y);
check('a click on the border keeps it open', repl.menuOpen);
click(0, tui.overlay.x + 3, tui.overlay.y);
click(0, 1, 1, 'm');
repl.handleMouse('\x1b[<64;5;5M');
check('the wheel is ignored', repl.menuOpen);
repl.closeMenu();

/* the items that need a request are greyed out while idle (no hotkey runs them) */
repl.handleKey('\x1bm');
repl.handleKey('\x1b[A'); // cancel is disabled: wraps to the last
repl.handleKey('\x1b');
check('nothing ran by accident', ran.length === 3);

tui.close();
console.log('test-menu-open: ok');
