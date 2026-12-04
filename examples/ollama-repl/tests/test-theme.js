/* test-theme.js: the mutable palette (override, save, load, listeners) and the theme editor's layout and picker keys (no terminal) */
import { loadFile } from 'std';
import { ACCENT, ENTRIES, FILE, STOPS, TOOL_COLORS, WARN, defaultColor, getColor, hexToRgb, loadTheme, normalizeHex, onThemeChange, readTheme, resetColor, rgbToHex, saveTheme, setColor, themeOverrides, themeVersion } from '../lib/palette.js';
import { editorHeights, entryRows, pickerKey, rowOf, rowText, ThemeEditor } from '../lib/tui/theme-editor.js';

const check = (what, ok) => {
  if(!ok) throw new Error(`test-theme: ${what}`);
};
const dir = `${process.env.TMPDIR ?? '/tmp'}/test-theme-${Date.now()}.json`;

/* the tests colour-check against the default palette: ignore the user's theme.json */
loadTheme({});

/* hex helpers */
check('normalize', normalizeHex('#AbCdEf') === '#abcdef' && normalizeHex('abcdef') === null && normalizeHex('#abc') === null && normalizeHex(5) === null);
check('rgb round trip', rgbToHex(hexToRgb('#12ab9f')) === '#12ab9f' && rgbToHex([300, -4, 7.4]) === '#ff0007');

/* every entry is a colour with a default and a getter */
check('entries', ENTRIES.length > 40 && ENTRIES.every(e => /^#[0-9a-f]{6}$/.test(getColor(e.name)) && defaultColor(e.name) === getColor(e.name)));
check('no duplicate names', new Set(ENTRIES.map(e => e.name)).size === ENTRIES.length);
check('nothing changed yet', Object.keys(themeOverrides()).length === 0);

/* a change shows in the live bindings, the shared array and object, and the derived accent and warning */
let events = 0;
const off = onThemeChange(() => events++);
const v0 = themeVersion();
check('set', setColor('FILE', '#112233') && FILE === '#112233' && events === 1 && themeVersion() === v0 + 1);
check('same value is no event', setColor('FILE', '#112233') && events === 1);
check('bad value', !setColor('FILE', 'red') && !setColor('NOPE', '#000000') && FILE === '#112233');
setColor('STOPS.0', '#010203');
setColor('STOPS.2', '#040506');
setColor('TOOL_COLORS.grep', '#070809');
check('stops follow', STOPS[0] === '#010203' && ACCENT === '#010203' && WARN === '#040506' && TOOL_COLORS.grep === '#070809');
check('overrides hold only the changes', JSON.stringify(Object.keys(themeOverrides()).sort()) === JSON.stringify(['FILE', 'STOPS.0', 'STOPS.2', 'TOOL_COLORS.grep']));

/* save, read back, reset */
check('save', saveTheme(dir) && readTheme(dir)['TOOL_COLORS.grep'] === '#070809' && JSON.parse(loadFile(dir)).FILE === '#112233');
resetColor('FILE');
check('reset', FILE === defaultColor('FILE') && !('FILE' in themeOverrides()));
loadTheme(readTheme(dir));
check('load', FILE === '#112233' && STOPS[0] === '#010203');
loadTheme({});
check('load {} resets all', Object.keys(themeOverrides()).length === 0 && ACCENT === defaultColor('STOPS.0'));
check('bad file', Object.keys(readTheme('/nonexistent/x.json')).length === 0);
off();

/* the editor's list: a heading per group, every entry once, the cursor's row found */
const rows = entryRows();
check('rows', rows.filter(r => r.index !== undefined).length === ENTRIES.length && rows[0].heading === 'gradient' && rowOf(rows, 0) === 1);
check('heights', editorHeights(40) === 31 && editorHeights(5) === 3);
check('row text', rowText(ENTRIES[0], { pointer: '▶', width: 80 }).startsWith('▶ ') && rowText(ENTRIES[0], { width: 80 }).slice(5).startsWith('STOPS.0'));
setColor('STOPS.0', '#010203');
check('changed row marked', rowText(ENTRIES[0], { width: 80 }).endsWith('*') && rowText(ENTRIES[1], { width: 80 }).endsWith(' '));
loadTheme({});

/* the picker keys as the line editor delivers them */
const s0 = { rgb: [10, 20, 30], channel: 0 };
check('right', pickerKey(s0, '\x1b[C').rgb[0] === 11);
check('shift right', pickerKey(s0, '\x1b[1;2C').rgb[0] === 26);
check('down is the next channel', pickerKey(s0, '\x1b[B').channel === 1 && pickerKey({ ...s0, channel: 2 }, '\x1b[B').channel === 0);
check('end', pickerKey(s0, '\x1b[F').rgb[0] === 255 && pickerKey(s0, '\x1b[H').rgb[0] === 0);
check('other key', pickerKey(s0, 'x') === s0 || pickerKey(s0, 'x').rgb.join() === '10,20,30');

/* the editor without a terminal: keys change the palette, s saves, q warns once about unsaved colours */
const written = [];
const out = { fileno: () => -1 };
const ed = new ThemeEditor({ out, onClose: () => written.push('closed') });
ed.cols = 80;
ed.rows = 30;
ed.draw = () => {};
check('frame fits', ed.frame().length === 30 && ed.frame().every(l => typeof l === 'string'));
ed.key('\x1b[B');
check('moves', ed.cursor === 1);
ed.key('\r');
check('picker focus', ed.focus === 'picker');
ed.key('\x1b[C');
check('picker edits the colour', getColor('STOPS.1') !== defaultColor('STOPS.1') && ed.unsaved);
ed.key('\r');
check('back to the list', ed.focus === 'list');
ed.key('r');
check('r resets', getColor('STOPS.1') === defaultColor('STOPS.1') && !ed.unsaved);
setColor('FILE', '#445566');
ed.key('q');
check('first q warns', written.length === 0 && ed.note.includes('not saved'));
ed.key('u');
check('u goes back', FILE === defaultColor('FILE') && !ed.unsaved);
loadTheme({});
console.log('ok');
