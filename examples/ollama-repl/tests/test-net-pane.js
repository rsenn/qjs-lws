/* test-net-pane.js: cards of one kind one under the other are told apart by a black line in fill mode */
import { stackBlocks } from '../lib/tui/net-pane.js';
import { getColor, getPanelMode, setPanelMode } from '../lib/palette.js';

const check = (what, ok) => {
  if(!ok) throw new Error(`test-net-pane: ${what}`);
};
const strip = s => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
const card = (kind, text) => ({ kind, lines: [text.padEnd(10), ''.padEnd(10)] });
const was = getPanelMode('net.model');

setPanelMode('net.model', 'fill');
let out = stackBlocks([card('model', 'a'), card('model', 'b'), card('control', 'c')]);
check('a separator goes between two cards of one kind', out.length === 7 && /^─{10}$/.test(strip(out[2])));
check('the separator is black on the card colour', out[2].includes('38;2;0;0;0') && out[2].includes(`48;2;`));
check('no separator between different kinds', !/^─+$/.test(strip(out[5])) && strip(out[5]).startsWith('c'));
check('one card has none', stackBlocks([card('model', 'a')]).length === 2);

setPanelMode('net.model', 'border');
out = stackBlocks([card('model', 'a'), card('model', 'b')]);
check('border mode has its own border, no separator', out.length === 4);

setPanelMode('net.model', was);
console.log('test-net-pane: ok');
