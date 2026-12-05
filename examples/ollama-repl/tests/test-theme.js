/* test-theme.js: the mutable palette (override, save, load, listeners) and the theme editor's layout and picker keys (no terminal) */
import { loadFile, open as fopen } from 'std';
import { PANEL_TYPES, getPanelMode, panelStyle, setPanelMode, ACCENT, ENTRIES, FILE, STOPS, TOOL_COLORS, WARN, defaultColor, getColor, hexToRgb, loadTheme, normalizeHex, onThemeChange, readTheme, resetColor, rgbToHex, saveTheme, setColor, themeOverrides, themeVersion } from '../lib/palette.js';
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

/* panel types: a mode and a colour per mode; the entry PANEL.<type> is the colour of the active mode */
{
  const st = t => JSON.stringify(panelStyle(t));
  check('panel defaults', st('info') === '{"kind":"box","border":"#2dd4bf"}' && st('net.tcp') === '{"kind":"plain","background":"#2a2a2a"}' && st('nope') === '{}');
  check('panel entries', PANEL_TYPES.length === 14 && PANEL_TYPES.every(t => ENTRIES.some(e => e.name === `PANEL.${t.name}` && e.group === 'panels')));

  setColor('PANEL.thinking', '#112233');
  check('colour goes to the active mode', getColor('PANEL.thinking') === '#112233' && st('thinking') === '{"kind":"box","border":"#112233"}');
  check('only the changed mode shows in the overrides', JSON.stringify(themeOverrides()) === '{"PANEL.thinking.border":"#112233"}');

  check('flip to fill brings its own colour', setPanelMode('thinking', 'fill') && st('thinking') === '{"kind":"plain","background":"#3a1f18"}' && getPanelMode('thinking') === 'fill');
  check('flip back keeps the edited colour', setPanelMode('thinking', 'border') && st('thinking') === '{"kind":"box","border":"#112233"}');
  check('bad mode and type', !setPanelMode('thinking', 'glow') && !setPanelMode('nope', 'fill') && getPanelMode('thinking') === 'border');

  let events = 0;
  const off = onThemeChange(() => events++);
  setPanelMode('tool', 'fill');
  setPanelMode('tool', 'fill');
  check('a mode change is one event, the same mode none', events === 1);
  off();
  check('mode in the overrides', themeOverrides()['PANEL.tool.mode'] === 'fill');

  /* save and load go through theme.json */
  check('saved', saveTheme(dir));
  loadTheme({});
  check('loadTheme({}) is the default', st('tool') === '{"kind":"box","border":"#c084fc"}' && JSON.stringify(themeOverrides()) === '{}');
  loadTheme(readTheme(dir));
  check('theme.json restores mode and colours', st('tool') === '{"kind":"plain","background":"#2a1f3d"}' && getColor('PANEL.thinking') === '#112233');

  const f = fopen(dir, 'w');
  f.puts('{"PANEL.tool.mode":"glow","PANEL.nope.mode":"fill","PANEL.info.border":"red","PANEL.info.fill":"#102030","PANEL.error.mode":"fill"}');
  f.close();
  check('bad values in theme.json are dropped, good ones kept', JSON.stringify(readTheme(dir)) === '{"PANEL.info.fill":"#102030","PANEL.error.mode":"fill"}');
  resetColor('PANEL.thinking');
  resetColor('PANEL.tool');
  check('reset puts mode and both colours back', JSON.stringify(themeOverrides()) === '{}');
  loadTheme({ 'PANEL.info': '#abcdef', 'PANEL.net.tcp.mode': 'border', 'PANEL.error.mode': 'glow' });
  check('the entry name and modes load', st('info') === '{"kind":"box","border":"#abcdef"}' && getPanelMode('net.tcp') === 'border' && getPanelMode('error') === 'border');
  loadTheme({});

  /* the editor: a chip on the row, m flips the mode, only on a panel row */
  const at = n => ENTRIES.findIndex(e => e.name === n);
  const row = n => rowText(ENTRIES[at(n)]);
  check('chip on a panel row, none on another', row('PANEL.info').endsWith('[border]') && row('PANEL.net.tcp').endsWith('[fill]') && !/\[/.test(row('FILE')));
  ed.cursor = at('FILE');
  ed.key('m');
  check('m on another row says so', ed.note.includes('only on a panel row') && getPanelMode('info') === 'border');
  ed.cursor = at('PANEL.info');
  ed.key('m');
  check('m flips the mode', getPanelMode('info') === 'fill' && row('PANEL.info').endsWith('[fill]') && ed.unsaved);
  check('the key line names m on a panel row', ed.frame().some(l => l.includes('m border/fill')));
  ed.key('\r');
  ed.key('m');
  check('m works in the picker: fill goes to both', getPanelMode('info') === 'both' && ed.focus === 'picker' && row('PANEL.info').endsWith('[both]'));
  ed.cols = 180; /* the key line of the picker is cut at the width */
  check('the key line names b in both mode too', ed.frame().some(l => l.includes('b border/background')));
  ed.cols = 80;

  /* both mode: the picker edits the border colour, b switches it to the background colour and back */
  const border0 = getColor('PANEL.info.border');
  const fill0 = getColor('PANEL.info.fill');
  ed.key('\x1b[1;5C');
  check('both mode: the picker edits the border colour', getColor('PANEL.info.border') !== border0 && getColor('PANEL.info.fill') === fill0 && ed.frame().some(l => l.includes('editing border')));
  ed.key('b');
  ed.key('\x1b[1;5C');
  check('b: the picker edits the background colour', getColor('PANEL.info.fill') !== fill0 && ed.side === 'fill' && ed.frame().some(l => l.includes('editing background')));
  check('both colours show in the drawn panel', JSON.stringify(panelStyle('info')) === JSON.stringify({ kind: 'box', border: getColor('PANEL.info.border'), background: getColor('PANEL.info.fill') }));
  ed.key('b');
  check('b again: back to the border colour', ed.side === 'border');
  ed.key('m');
  check('m from both: back to border, the side is reset', getPanelMode('info') === 'border' && ed.side === 'border');
  ed.key('\r');
  setColor('PANEL.info', '#010203');
  ed.key('r');
  check('r resets mode and colours of the type', getPanelMode('info') === 'border' && getColor('PANEL.info') === defaultColor('PANEL.info') && !ed.unsaved);
  loadTheme({});
}
console.log('ok');

/* Left/Right steps: plain 1, Alt 4, Shift 16, Ctrl 64, for both pickers */
{
  const rgb = { rgb: [100, 100, 100], channel: 0 };
  check('plain step', pickerKey(rgb, '\x1b[C').rgb[0] === 101);
  check('alt step', pickerKey(rgb, '\x1b[1;3C').rgb[0] === 104 && pickerKey(rgb, '\x1b[1;3D').rgb[0] === 96);
  check('shift step', pickerKey(rgb, '\x1b[1;2C').rgb[0] === 116);
  check('ctrl step', pickerKey(rgb, '\x1b[1;5C').rgb[0] === 164 && pickerKey(rgb, '\x1b[1;5D').rgb[0] === 36);
  check('ctrl step clamps', pickerKey({ rgb: [250, 0, 0], channel: 0 }, '\x1b[1;5C').rgb[0] === 255);
  const hsv = { hsv: [100, 50, 50], channel: 1 };
  check('hsv steps', pickerKey(hsv, '\x1b[1;3C', 'hsv').hsv[1] === 54 && pickerKey(hsv, '\x1b[1;5C', 'hsv').hsv[1] === 100);
}

/* a key draws with the cached preview, the full frame follows when no key came (timer); a drag on a slider follows the pointer */
{
  const e = new ThemeEditor({ out: { fileno: () => -1 }, mouse: true });
  e.cols = 148;
  e.rows = 40;
  const t0 = Date.now();
  e.frame();
  const full = Date.now() - t0;
  const t1 = Date.now();
  e.frame(true);
  check(`fast frame is cheaper than the full one (${Date.now() - t1} ms against ${full} ms)`, Date.now() - t1 < full / 3 || full < 15);
}
