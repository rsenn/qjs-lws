/* test-theme-sample.js: the theme editor's sample screen and its cell map (no terminal needed, but look.js only
   colours on a tty: run as `script -qec "qjsm tests/test-theme-sample.js" /dev/null`) */
import { exit } from 'std';
import { stringWidth, stripAnsi } from 'terminal';
import { sgrLines } from 'terminal/sgr';
import { piped } from '../lib/ansi.js';
import { ENTRIES, getColor, getPanelMode, loadTheme, onThemeChange, setColor, setPanelMode, themeOverrides } from '../lib/palette.js';
import { MAX_ENTRIES, cellMap, entryAt, entryOfColor, marker, usedEntries } from '../lib/tui/theme-cellmap.js';
import { SAMPLE_TOOLS, sampleLines } from '../lib/tui/theme-sample.js';

if(piped) {
  console.log('test-theme-sample: SKIP, stdout is not a tty (run under script -qec)');
  exit(0);
}

const check = (what, ok) => {
  if(!ok) throw new Error(`test-theme-sample: ${what}`);
};
const idx = name => ENTRIES.findIndex(e => e.name === name);

/* entries the sample cannot show, with the reason; anything else missing is a bug (a new palette entry that is not in the sample) */
const NOT_SHOWN = new Set([]);

/* markers */
check('markers fit', ENTRIES.length <= MAX_ENTRIES);
check('marker round trip', ENTRIES.every((e, i) => entryOfColor(marker(i)) === i));
check('no marker is black or a real colour', entryOfColor('#000000') === -1 && entryOfColor('#ffcc00') === -1 && entryOfColor(null) === -1 && entryOfColor(7) === -1);

/* the sample fits every width and has colour in it */
for(const w of [20, 60, 100, 160]) {
  const lines = sampleLines(w);
  check(`sample fits ${w}`, lines.length > 40 && lines.every(l => stringWidth(l) <= w));
}
check('sample is coloured', sampleLines(100).some(l => l !== stripAnsi(l)));
check('sample has a tool line per kind', SAMPLE_TOOLS.length === Object.keys(SAMPLE_TOOLS).length && ENTRIES.filter(e => e.name.startsWith('TOOL_COLORS.')).every(e => SAMPLE_TOOLS.includes(e.name.slice(12))));

/* the map: rows as long as the sample, every entry found, the palette untouched afterwards */
const before = { overrides: JSON.stringify(themeOverrides()), file: getColor('FILE') };
let events = 0;
const off = onThemeChange(() => events++);
const map = cellMap(100);
check('two change events, markers in and colours back', events === 2);
check('palette restored', JSON.stringify(themeOverrides()) === before.overrides && getColor('FILE') === before.file);
check('rows are the sample lines', map.rows.length === sampleLines(100).length);

const used = usedEntries(map);
const missing = ENTRIES.filter((e, i) => !used.has(i) && !NOT_SHOWN.has(e.name)).map(e => e.name);
check(`every entry is in the sample, missing: ${missing.join(', ')}`, missing.length === 0);

/* two entries with the same real colour stay apart */
setColor('FILE', '#123456');
setColor('TOKENS', '#123456');
const same = cellMap(100);
check('same hex, two entries', usedEntries(same).has(idx('FILE')) && usedEntries(same).has(idx('TOKENS')));
check('map unchanged by the colours', JSON.stringify([...usedEntries(same)].sort()) === JSON.stringify([...used].sort()));
setColor('FILE', before.file);
setColor('TOKENS', getColor('TOKENS') === '#123456' ? '#38bdf8' : getColor('TOKENS'));

/* a gradient cell maps to one of the stops */
const rule = map.rows[0].filter(c => c.ch === '─');
const stops = new Set([idx('STOPS.0'), idx('STOPS.1'), idx('STOPS.2')]);
check('gradient cells map to stops', rule.length > 20 && rule.every(c => stops.has(c.fg)) && rule[0].fg === idx('STOPS.0') && rule.at(-1).fg === idx('STOPS.2'));

/* a click at a known cell: the text of a tool line, a selected row (background only) */
const plain = map.rows.map(r => r.map(c => c.ch).join(''));
const at = (text, name) => {
  const row = plain.findIndex(l => l.includes(text));
  return { row, col: row < 0 ? -1 : stringWidth(plain[row].slice(0, plain[row].indexOf(text))) };
};
let p = at('read_file', 'x');
check('click on a tool name', entryAt(map, p.row, p.col + 2) === idx('TOOL_COLORS.read_file'));
p = at('selected row');
check('click on a selected row, background', entryAt(map, p.row, p.col) === idx('SELECT_BG'));
check('outside the sample', entryAt(map, 999, 0) === -1 && entryAt(map, 0, 9999) === -1);

off();
/* the editor: no preview on a narrow terminal, the sample beside the list on a wide one, the entry underlined */
import { ThemeEditor, editorHeights, previewWidth } from '../lib/tui/theme-editor.js';
import { firstRowOf, previewLines } from '../lib/tui/theme-cellmap.js';

check('preview widths', previewWidth(80) === 0 && previewWidth(111) === 0 && previewWidth(112) === 60 && previewWidth(300) === 120);

const edit = new ThemeEditor({ out: { fileno: () => -1 } });
edit.draw = () => {};
edit.rows = 40;
edit.cols = 80;
check('narrow: no sample', edit.frame().length === 40 && !edit.frame().some(l => stripAnsi(l).includes('no such file')));

edit.cols = 140;
let frame = edit.frame();
check('wide: frame fits', frame.length === 40 && frame.every(l => stringWidth(l) <= 140));
check('wide: sample beside the list', frame.some(l => stripAnsi(l).includes('no such file') || stripAnsi(l).includes('ollama-repl')) && stripAnsi(frame[2]).includes('STOPS.0'));

/* the cells of the highlighted entry are underlined, the others are not */
const m60 = cellMap(60);
/* the rows with an underlined cell, as sgrLines sees them */
const underlinedRows = lines => sgrLines(lines.join('\n')).flatMap((row, r) => (row.some(c => c.underline) ? [r] : []));
const none = previewLines(60, m60, -1);
const tool = previewLines(60, m60, idx('TOOL_COLORS.read_file'));
check('no entry, no underline', underlinedRows(none).length === 0);
check('an entry underlines only its rows', JSON.stringify(underlinedRows(tool)) === JSON.stringify([firstRowOf(m60, idx('TOOL_COLORS.read_file'))]));
check('underline keeps the text', tool.every((l, r) => stripAnsi(l) === stripAnsi(none[r])));

/* the preview follows the cursor: moving to read_file scrolls its row into view */
edit.cursor = idx('TOOL_COLORS.spawn_agent');
edit.frame();
check('scrolled to the entry', edit.previewTop >= 0 && edit.frame().some(l => stripAnsi(l).includes('spawn_agent') && stripAnsi(l).includes('summarise')));

/* keys and clicks in the preview: the frame says where things are on screen */
edit.cols = 140;
edit.rows = 40;
edit.cursor = 0;
edit.focus = 'list';
edit.frame();
const screen = () => edit.frame().map(stripAnsi);
const where = text => {
  const rows = screen();
  const y = rows.findIndex(l => l.includes(text));
  return { y: y + 1, x: y < 0 ? -1 : stringWidth(rows[y].slice(0, rows[y].indexOf(text))) + 1 };
};
const click = (x, y, b = 0) => edit.mouse(`\x1b[<${b};${x};${y}M`);

let w = where('TODO.md');
click(w.x + 2, w.y);
check('click on a preview cell selects its entry', edit.cursor === idx('FILE'));
w = where('spawn_agent summarise');
click(w.x + 2, w.y);
check('click on a tool name', edit.cursor === idx('TOOL_COLORS.spawn_agent'));
w = where('summarise');
click(w.x + 1, w.y);
check('plain text selects nothing and says so', edit.cursor === idx('TOOL_COLORS.spawn_agent') && edit.note.includes('no theme colour'));

edit.cursor = 0;
w = where('STOPS.1');
check('the list is scrolled back', w.y > 0);
click(w.x + 2, w.y);
check('click on a list row', edit.cursor === idx('STOPS.1'));
w = where('gradient');
click(w.x, w.y);
check('a heading row selects nothing', edit.cursor === idx('STOPS.1'));

edit.cursor = 0;
edit.frame();
edit.mouse('\x1b[<65;10;10M');
check('wheel down moves the list 3 rows', edit.cursor === 3);
edit.mouse('\x1b[<64;10;10M');
check('wheel up moves it back', edit.cursor === 0);

const sliderY = editorHeights(40) + 5;
const rgb0 = getColor('STOPS.0');
edit.mouse(`\x1b[<0;${3 + 2 + 31};${sliderY}M`);
check('click on a slider sets the channel', getColor('STOPS.0') !== rgb0 && getColor('STOPS.0').slice(1, 3) === 'ff');
loadTheme({});

/* the cell cursor: Tab, arrows, Enter */
edit.cursor = idx('TOOL_COLORS.read_file');
edit.key('\t');
check('tab enters the preview', edit.focus === 'preview' && edit.cell.row === firstRowOf(cellMap(previewWidth(140)), idx('TOOL_COLORS.read_file')));
edit.key('\x1b[B');
edit.key('\x1b[C');
check('arrows move the cell cursor', edit.cell.row > 0);
edit.key('\x1b[A');
edit.key('\x1b[D');
edit.key('\r');
check('enter selects the entry of the cell', edit.focus === 'list' && edit.cursor >= 0);
edit.key('p');
check('p enters the preview too', edit.focus === 'preview');
edit.key('\x1b');
check('esc leaves it', edit.focus === 'list');
edit.cols = 80;
edit.key('\t');
check('narrow: tab still goes to the picker', edit.focus === 'picker');

/* a panel type in `both` mode: the cell map is built with the mode as it is, and the border and the background cells both map to its entry */
{
  const before = JSON.stringify(themeOverrides());
  setPanelMode('info', 'both');
  const both = cellMap(100);
  check('the mode is still both after the map', getPanelMode('info') === 'both');
  check('the type is on the map in both mode', usedEntries(both).has(idx('PANEL.info')));
  const cells = both.rows.flat().filter(c => c.fg === idx('PANEL.info') || c.bg === idx('PANEL.info'));
  check('border cells and background cells map to it', cells.some(c => c.fg === idx('PANEL.info')) && cells.some(c => c.bg === idx('PANEL.info')));
  setPanelMode('info', 'border');
  loadTheme(JSON.parse(before));
}

console.log('test-theme-sample: ok');
