/* test-press-counter.js: Esc three times within 2 seconds */
import { PressCounter } from '../lib/tui/press-counter.js';

const check = (what, ok) => {
  if(!ok) throw new Error(`test-press-counter: ${what}`);
};

const c = new PressCounter(3, 2000);
check('first', c.press(0) === false);
check('second', c.press(500) === false);
check('third within the window', c.press(1000) === true);
check('starts over after a hit', c.press(1100) === false && c.press(1200) === false && c.press(1300) === true);

const d = new PressCounter(3, 2000);
d.press(0);
d.press(1000);
check('too slow: the first one is out of the window', d.press(2500) === false);
check('but the next two are recent', d.press(2600) === true);

const e = new PressCounter(3, 2000);
e.press(0);
e.press(100);
e.reset();
check('reset forgets', e.press(200) === false && e.press(300) === false && e.press(400) === true);

check('exactly at the window edge is out', (() => { const f = new PressCounter(2, 1000); f.press(0); return f.press(1000) === false; })());
check('a count of one hits at once', new PressCounter(1, 1000).press(0) === true);

console.log('test-press-counter: ok');
