/**
 * theme-editor: the colour palette full-screen - a list of the colours with a swatch each, below it the
 * rgbPicker and hsvPicker of qjs-modules' terminal widgets for the highlighted one and a sample line. Every edit applies at once
 * (palette.js setColor, the TUI recolours), `s` saves theme.json. On a wide terminal (previewWidth) the sample
 * screen of theme-sample.js sits right of the list, the cells of the highlighted entry underlined. Decided in
 * doc/ARCHITECTURE.md, "Theme editor".
 *
 * ```js
 * const e = new ThemeEditor({ out: std.out, onClose });
 * e.open();
 * e.key('\x1b[B');   // keys from the line editor, until onClose
 * ```
 *
 * The layout and the key handling of the picker are plain functions (editorHeights, entryRows, pickerKey) so they are
 * tested without a terminal.
 */
import { decodeKeys, mouseDisable, mouseEnable, pad, stringWidth, truncate, ttyWrite, windowSize } from 'terminal';
import * as terminal from 'terminal';
import { clearTimeout, setTimeout } from 'os';
import { hsvKey, hsvPicker, rgbKey, rgbPicker } from 'terminal/widgets';
import { bgSgr } from '../ansi.js';
import { ENTRIES, defaultColor, getColor, getPanelMode, hexToRgb, loadTheme, resetColor, setPanelMode, rgbToHex, saveTheme, setColor, themeOverrides, SELECT_BG } from '../palette.js';
import { scrollOffset } from './session-browser.js';
import { cellMap, entryAt, entryOfCell, firstCellOf, firstRowOf, previewLines } from './theme-cellmap.js';

const syncWrite = terminal.syncOutput ?? ttyWrite;
const CSI = '\x1b[';
const goto = row => `${CSI}${row};1H`;
const fgSgr = hex => `${CSI}38;2;${hexToRgb(hex).join(';')}m`;

/** the entries that colour a background: the sample shows them as one */
const BACKGROUNDS = new Set(['SELECT_BG', 'MARK_BG', 'CODE_BG']);

/** rows below the list: rule, description, sample, the pickers' 3 sliders and their preview */
export const BELOW = 7;

/** the list's width when the preview sits beside it, and the narrowest terminal that has room for both */
export const LIST_WIDTH = 50;
export const WIDE_COLS = 112;

/** gap between side-by-side RGB and HSV pickers */
const PICKER_GAP = 4;

/** width of a single picker line excluding the 1-char label and 4-char (' ' + 3-digit value) suffix: slider + 1 space */
const pickerBlockWidth = width => width + 6;

/** the width of the preview beside the list: 0 on a terminal too narrow for it */
export const previewWidth = cols => (cols >= WIDE_COLS ? Math.min(120, cols - LIST_WIDTH - 2) : 0);

/** whether RGB and HSV pickers fit side-by-side on `cols` columns */
export const canSideBySidePickers = cols => cols >= 2 * (8 + 6) + PICKER_GAP + 4;

/** the width of the picker's sliders */
export const pickerWidth = cols => (canSideBySidePickers(cols) ? Math.max(8, Math.min(32, Math.floor((cols - PICKER_GAP - 14) / 2))) : Math.max(8, Math.min(32, cols - 12)));

/** rows of the screen -> the list's height: the header and the key line take 2, `BELOW` the picker (3 rows at least) */
export const editorHeights = rows => Math.max(3, rows - 2 - BELOW);

function rgbToHsv(r, g, b) {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;

  if(d !== 0) {
    if(max === r) h = ((g - b) / d) % 6;
    else if(max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h = Math.round(h * 60);
    if(h < 0) h += 360;
  }

  const s = max === 0 ? 0 : d / max;
  const v = max;
  return [h, Math.round(s * 100), Math.round(v * 100)];
}

/** the rows of the list: a heading per group and the index of every entry, in order */
export function entryRows(entries = ENTRIES) {
  const rows = [];
  let group = null;

  entries.forEach((e, i) => {
    if(e.group !== group) rows.push({ heading: (group = e.group) });
    rows.push({ index: i });
  });
  return rows;
}

/** the row of `entryRows()` an entry is in */
export const rowOf = (rows, index) => rows.findIndex(r => r.index === index);

/**
 * the picker's state after a key as the line editor delivers it (a raw string): rgbKey() or hsvKey() of the decoded key.
 *
 * @param {{rgb?: number[], hsv?: number[], channel: number}} state
 * @param {string} raw    e.g. '\x1b[C' (right), '\x1b[1;2C' (shift-right)
 * @param {'rgb' | 'hsv'} [mode]
 */
export function pickerKey(state, raw, mode = 'rgb') {
  const key = decodeKeys(raw, true).keys[0]?.key;
  if(!key) return state;

  const apply = (s, k) => (mode === 'hsv' ? hsvKey(s, k) : rgbKey(s, k));
  const sides = key.name === 'left' || key.name === 'right';

  /* Left/Right steps: plain 1, Alt 4, Shift 16, Ctrl 64 (the widgets know plain and Shift only) */
  if(sides && (key.ctrl || key.meta || key.shift)) {
    const base = { name: key.name, shift: !!(key.shift || key.ctrl) };
    const n = key.ctrl || key.meta ? 4 : 1;
    for(let i = 0; i < n; i++) state = apply(state, base);
    return state;
  }

  return apply(state, key);
}

/** what the list shows for one entry: the pointer, a swatch, the name, the hex and a * when it was changed (no colour) */
export function rowText(entry, { pointer = ' ', width = 80 } = {}) {
  const hex = getColor(entry.name);
  const both = panelOf(entry.name) && getPanelMode(panelOf(entry.name)) === 'both';
  const mark = hex === defaultColor(entry.name) && (!both || getColor(`${entry.name}.fill`) === defaultColor(`${entry.name}.fill`)) ? ' ' : '*';
  const mode = panelOf(entry.name) ? ` [${getPanelMode(panelOf(entry.name))}]` : '';
  return `${pointer} ${'  '} ${pad(entry.name, Math.min(26, Math.max(10, width - 24)))} ${hex} ${mark}${mode}`;
}

/** the panel type of an entry named `PANEL.<type>`, undefined for any other entry */
export const panelOf = name => (name.startsWith('PANEL.') ? name.slice(6) : undefined);

/** the colour of an entry as the editor draws its swatch: a background of two cells */
export const swatch = hex => `${bgSgr(hex)}  ${CSI}0m`;

const pointerColor = `${CSI}1;93m`;

/** how long no key must have come before the preview is rebuilt (a frame with it costs 140 ms, one without 8 ms) */
export const PREVIEW_IDLE_MS = 80;

/** how often the mouse mode is sent again while the editor is open: some terminals drop it after a moment */
export const MOUSE_REASSERT_MS = 1000;

export class ThemeEditor {
  #out;
  #open = false;
  #saved;
  #warned = false;
  cols = 80;
  rows = 24;
  cursor = 0;
  offset = 0;
  focus = 'list';
  pickerPane = 'rgb';
  channel = 0;
  note = '';
  previewTop = 0;
  cell = { row: 0, k: 0 };
  #map = null;
  #ownMouse = false;
  #cache = null;
  /** in `both` mode of a panel row: which of its two colours the picker edits, 'border' or 'fill' (the background) */
  side = 'border';
  #timer = null;
  #mouseTimer = null;
  #dragging = false;

  /**
   * @param {object} o
   * @param {FILE} o.out
   * @param {() => void} [o.onClose]
   * @param {(cols: number, label: string) => string} [o.header]
   * @param {boolean} [o.sync]
   * @param {boolean} [o.mouse]  whether mouse reports are on already (the TUI's setting); if not, the editor turns them on while it is open
   */
  constructor({ out, onClose, header, sync = false, mouse = true }) {
    this.#out = out;
    this.mouseOn = mouse;
    this.onClose = onClose;
    this.sync = sync;
    this.header = header ?? ((cols, label) => `${CSI}7m${pad(` ${label}`, cols)}${CSI}0m`);
    this.#saved = themeOverrides();
    this.listRows = entryRows();
  }

  get isOpen() {
    return this.#open;
  }

  get current() {
    return ENTRIES[this.cursor];
  }

  /** the colour the picker edits: the entry's own, or in `both` mode of a panel row the side chosen with `b` */
  get colorName() {
    const e = this.current;
    return panelOf(e.name) && getPanelMode(panelOf(e.name)) === 'both' ? `${e.name}.${this.side}` : e.name;
  }

  /** whether the colours differ from what theme.json holds */
  get unsaved() {
    return JSON.stringify(themeOverrides()) !== JSON.stringify(this.#saved);
  }

  open() {
    this.#open = true;
    ttyWrite(this.#out, `${CSI}?1049h${CSI}?1007h${CSI}?25l`);
    /* drag mode (1002) reports presses, releases, the wheel and motion with a button held, so a slider can be dragged */
    mouseEnable(this.#out, 'drag');
    this.#ownMouse = !this.mouseOn;
    this.#keepMouse();
    this.resize();
    return this;
  }

  /* the mouse mode again, every MOUSE_REASSERT_MS, until the editor closes */
  #keepMouse() {
    this.#mouseTimer = setTimeout(() => {
      this.#mouseTimer = null;
      if(!this.#open) return;
      mouseEnable(this.#out, 'drag');
      this.#keepMouse();
    }, MOUSE_REASSERT_MS);
  }

  resize() {
    [this.cols, this.rows] = windowSize(this.#out);
    this.draw();
  }

  #hsvCol(width) {
    return 3 + pickerBlockWidth(width) + PICKER_GAP;
  }

  #pickerLines(rgb, width) {
    const rgbLines = rgbPicker({ rgb, channel: this.pickerPane === 'rgb' ? this.channel : -1 }, { width });
    const hsvLines = hsvPicker({ hsv: rgbToHsv(...rgb), channel: this.pickerPane === 'hsv' ? this.channel : -1 }, { width });

    if(canSideBySidePickers(this.cols)) {
      const gap = ' '.repeat(PICKER_GAP);
      return rgbLines.map((line, i) => `  ${line}${gap}${hsvLines[i] ?? ''}`);
    }
    return [...rgbLines.map(line => `  ${line}`), ...hsvLines.map(line => `  ${line}`)];
  }

  /** the screen as rows of text, without cursor movement */
  frame(fast = false) {
    const { cols, rows } = this;
    const height = editorHeights(rows);
    const side = previewWidth(cols);
    const listCols = side ? LIST_WIDTH : cols;
    const e = this.current;
    const hex = getColor(this.colorName);
    const out = [this.header(cols, truncate(`theme - ${ENTRIES.length} colours${this.unsaved ? ' - unsaved' : ''}`, cols - 4))];

    this.offset = scrollOffset(rowOf(this.listRows, this.cursor), this.offset, height, this.listRows.length);

    for(let k = 0; k < height; k++) {
      const row = this.listRows[this.offset + k];
      let line = '';

      if(row?.heading) line = `${CSI}2m ${row.heading}${CSI}0m`;
      else if(row) {
        const entry = ENTRIES[row.index];
        const here = row.index === this.cursor;
        const text = rowText(entry, { pointer: here ? '▶' : ' ', width: listCols });
        /* the text is: pointer, space, two cells for the swatch, space, name ...; the pointer and the swatch get colour */
        const colored = `${here ? `${pointerColor}▶${CSI}0m` : ' '} ${swatch(getColor(entry.name))}${text.slice(4)}`;
        const cur = bgSgr(SELECT_BG);
        line = here ? `${cur}${colored.replaceAll(`${CSI}0m`, `${CSI}0m${cur}`)}${' '.repeat(Math.max(0, listCols - 1 - stringWidth(text)))}${CSI}0m` : colored;
      }
      out.push(line);
    }

    if(side) {
      const preview = this.#preview(side, height, fast);
      for(let k = 0; k < height; k++) out[1 + k] = `${truncate(out[1 + k], LIST_WIDTH)}${' '.repeat(Math.max(0, LIST_WIDTH - stringWidth(truncate(out[1 + k], LIST_WIDTH))))} ${preview[k] ?? ''}`;
    }

    out.push(`${CSI}2m${'─'.repeat(Math.max(0, cols - 1))}${CSI}0m`);
    out.push(` ${CSI}2m${e.name}${CSI}0m  ${e.desc}${panelOf(e.name) && getPanelMode(panelOf(e.name)) === 'both' ? `  ${CSI}33mediting ${this.side === 'fill' ? 'background' : 'border'}${CSI}0m` : ''}${hex === defaultColor(this.colorName) ? '' : `  ${CSI}2m(default ${defaultColor(this.colorName)})${CSI}0m`}`);

    const text = 'The quick brown fox jumps over 42 lazy dogs';
    out.push(` ${CSI}2msample${CSI}0m  ${BACKGROUNDS.has(e.name) ? `${bgSgr(hex)} ${text} ${CSI}0m` : `${fgSgr(hex)}${text}${CSI}0m`}`);

    const width = pickerWidth(cols);
    for(const line of this.#pickerLines(hexToRgb(hex), width)) out.push(line);

    const keys =
      this.focus === 'preview'
        ? ' ←↑↓→ PgUp PgDn Home End move · ⏎ select the colour of this cell · Esc back to the list'
        : this.focus === 'picker'
          ? ` Tab RGB/HSV · ↑↓ channel · ←→ ±1 (alt ±4, shift ±16, ctrl ±64) · drag a bar · Home/End min/max${panelOf(this.current.name) ? ' · m border/fill/both · b border/background' : ''} · ⏎ back to the list`
          : ` ↑↓ PgUp PgDn Home End choose · ⏎ edit${previewWidth(cols) ? ' · Tab/p/click preview' : ''}${panelOf(this.current.name) ? ' · m border/fill/both · b border/background' : ''} · r reset · R reset all · s save · u undo · q close`;
    out.push(this.note ? `${CSI}33m${this.note}${CSI}0m` : `${CSI}2m${keys}${CSI}0m`);
    return out.map(l => truncate(l, cols));
  }

  /* `height` rows of the sample, its top scrolled so that the selected entry's first cell shows; the map is made again
     only when the width changes (the entry of a cell does not depend on the colours) */
  #preview(width, height, fast) {
    if(this.#map?.width !== width) this.#map = cellMap(width);

    /* fast: the preview of the last full frame (the colours and marks of the last quiet moment), rebuilt by the timer */
    if(!(fast && this.#cache?.width === width)) this.#cache = { width, lines: previewLines(width, this.#map, this.cursor, this.focus === 'preview' ? this.cell : null) };
    const lines = this.#cache.lines;
    const at = this.focus === 'preview' ? this.cell.row : firstRowOf(this.#map, this.cursor);

    if(at >= 0 && (at < this.previewTop || at >= this.previewTop + height)) this.previewTop = this.focus === 'preview' ? Math.max(0, at - Math.floor(height / 2)) : at - 1;
    this.previewTop = Math.max(0, Math.min(this.previewTop, lines.length - height));
    return lines.slice(this.previewTop, this.previewTop + height).map(l => truncate(l, width));
  }

  /** `fast`: after a key, with the cached preview; the full frame follows when no key came for PREVIEW_IDLE_MS */
  draw(fast = false) {
    clearTimeout(this.#timer);
    this.#timer = null;

    const lines = this.frame(fast);
    const out = lines.map((l, i) => `${goto(i + 1)}${CSI}2K${l}`).join('');
    (this.sync ? syncWrite : ttyWrite)(this.#out, out);

    if(fast && previewWidth(this.cols))
      this.#timer = setTimeout(() => {
        this.#timer = null;
        if(this.#open) this.draw();
      }, PREVIEW_IDLE_MS);
  }

  /* a mouse key on a slider of the active or clicked picker */
  #slider(key, row, pane) {
    const width = pickerWidth(this.cols);
    const rgb = hexToRgb(getColor(this.colorName));
    if(pane) this.pickerPane = pane;

    if(this.pickerPane === 'hsv') {
      const next = hsvKey({ hsv: rgbToHsv(...rgb), channel: this.channel }, key, { row, col: this.#hsvCol(width), width });
      this.channel = next.channel;
      setColor(this.colorName, rgbToHex(hsvToRgbForEditor(...next.hsv)));
    } else {
      const next = rgbKey({ rgb, channel: this.channel }, key, { row, col: 3, width });
      this.channel = next.channel;
      setColor(this.colorName, rgbToHex(next.rgb));
    }
  }

  #enterPreview() {
    if(this.#map?.width !== previewWidth(this.cols)) this.#map = cellMap(previewWidth(this.cols));
    this.cell = firstCellOf(this.#map, this.cursor);
    this.focus = 'preview';
  }

  /* selects the entry of a preview cell: the list cursor goes there; a cell with no theme colour says so */
  #select(entry) {
    if(entry < 0) this.note = ' this cell has no theme colour (the terminal draws it)';
    else {
      this.cursor = entry;
      this.focus = 'list';
    }
  }

  /* keys while the cell cursor is in the preview */
  #previewKey(keys, was) {
    const rows = this.#map?.rows ?? [];
    const page = Math.max(1, editorHeights(this.rows) - 1);
    const at = (row, k) => {
      row = Math.max(0, Math.min(rows.length - 1, row));
      return { row, k: Math.max(0, Math.min((rows[row]?.length ?? 1) - 1, k)) };
    };
    const { row, k } = this.cell;

    if(keys === '\x1b[A' || keys === 'k') this.cell = at(row - 1, k);
    else if(keys === '\x1b[B' || keys === 'j') this.cell = at(row + 1, k);
    else if(keys === '\x1b[D' || keys === 'h') this.cell = at(row, k - 1);
    else if(keys === '\x1b[C' || keys === 'l') this.cell = at(row, k + 1);
    else if(keys === '\x1b[5~') this.cell = at(row - page, k);
    else if(keys === '\x1b[6~') this.cell = at(row + page, k);
    else if(keys === '\x1b[H') this.cell = at(row, 0);
    else if(keys === '\x1b[F') this.cell = at(row, 9999);
    else if(keys === '\r') this.#select(entryOfCell(this.#map, row, k));
    else if(keys === '\x1b' || keys === '\x1b\x1b' || keys === '\t' || keys === 'q') this.focus = 'list';
    else this.note = was;
  }

  /**
   * an SGR mouse report (what handleMouse of the chat REPL passes on): the wheel moves the list 3 rows, or a slider
   * when over a picker; the left button selects the entry of a preview cell or of a list row, or sets a slider
   *
   * @param {string} raw  e.g. '\x1b[<0;60;12M'
   */
  mouse(raw) {
    const key = decodeKeys(raw, true).keys[0]?.key;
    const m = key?.mouse;
    if(!m) return this.#open;

    const { cols, rows } = this;
    const height = editorHeights(rows);
    const side = previewWidth(cols);
    const pickerRow = height + 5;
    const width = pickerWidth(cols);
    const hsvCol = this.#hsvCol(width);
    const onSideBySide = canSideBySidePickers(cols);
    const onRgb = onSideBySide && m.y >= pickerRow && m.y < pickerRow + 3 && m.x < hsvCol - 1;
    const onHsv = onSideBySide && m.y >= pickerRow && m.y < pickerRow + 3 && m.x >= hsvCol - 1;
    const onPicker = onSideBySide ? onRgb || onHsv : m.y >= pickerRow && m.y < pickerRow + 3;
    this.note = '';

    if(m.action === 'wheel') {
      if(onPicker) {
        this.#slider(key, pickerRow, onHsv ? 'hsv' : onRgb ? 'rgb' : undefined);
      } else this.#move(this.cursor + (m.button === 'wheelup' ? -3 : 3));
    } else if(m.action === 'release') {
      this.#dragging = false;
    } else if(m.button === 'left' && (m.action === 'press' || m.action === 'drag')) {
      this.#dragging = m.action === 'drag' ? this.#dragging : onPicker;
      if(m.action === 'drag') {
        if(this.#dragging) this.#slider(key, pickerRow, this.pickerPane);
      } else if(onPicker) {
        this.#slider(key, pickerRow, onHsv ? 'hsv' : onRgb ? 'rgb' : undefined);
      } else if(m.y >= 2 && m.y < 2 + height) {
        if(side && m.x >= LIST_WIDTH + 2) {
          if(this.#map?.width === side) this.#select(entryAt(this.#map, this.previewTop + m.y - 2, m.x - LIST_WIDTH - 2));
        } else if(m.x <= LIST_WIDTH || !side) {
          const row = this.listRows[this.offset + m.y - 2];
          if(row?.index !== undefined) {
            this.cursor = row.index;
            this.focus = 'list';
          }
        }
      }
    }

    if(this.#open) this.draw(true);
    return this.#open;
  }

  #move(to) {
    this.cursor = Math.max(0, Math.min(ENTRIES.length - 1, to));
  }

  #save() {
    this.note = saveTheme() ? ' saved to theme.json' : ' could not write theme.json';
    if(this.note.includes('saved')) this.#saved = themeOverrides();
  }

  /** one key from the line editor; returns false once the editor closed */
  key(keys) {
    const was = this.note;
    this.note = '';

    if(keys === '\x03' || (this.focus === 'list' && (keys === 'q' || keys === 'Q' || keys === '\x1b\x1b'))) {
      if(this.unsaved && !this.#warned) {
        this.#warned = true;
        this.note = ' not saved: s saves, q again keeps the colours for this run only, u goes back to the saved ones';
        this.draw();
        return true;
      }
      return (this.close(), false);
    }
    this.#warned = false;

    if(this.focus === 'preview') this.#previewKey(keys, was);
    else if(this.focus === 'picker') {
      if(keys === '\r' || keys === '\x1b' || keys === '\x1b\x1b' || keys === 'q') this.focus = 'list';
      else if(keys === '\t') this.pickerPane = this.pickerPane === 'rgb' ? 'hsv' : 'rgb';
      else if(keys === 'm') this.#flipMode();
      else if(keys === 'b') this.#flipSide();
      else {
        const rgb = hexToRgb(getColor(this.colorName));
        if(this.pickerPane === 'hsv') {
          const next = pickerKey({ hsv: rgbToHsv(...rgb), channel: this.channel }, keys, 'hsv');
          this.channel = next.channel;
          setColor(this.colorName, rgbToHex(hsvToRgbForEditor(...next.hsv)));
        } else {
          const next = pickerKey({ rgb, channel: this.channel }, keys, 'rgb');
          this.channel = next.channel;
          setColor(this.colorName, rgbToHex(next.rgb));
        }
      }
    } else if(keys === '\x1b[A' || keys === 'k') this.#move(this.cursor - 1);
    else if(keys === '\x1b[B' || keys === 'j') this.#move(this.cursor + 1);
    else if(keys === '\x1b[5~' || keys === 'b') this.#move(this.cursor - Math.max(1, editorHeights(this.rows) - 1));
    else if(keys === '\x1b[6~' || keys === ' ') this.#move(this.cursor + Math.max(1, editorHeights(this.rows) - 1));
    else if(keys === '\x1b[H' || keys === '\x1b[1~' || keys === 'g') this.#move(0);
    else if(keys === '\x1b[F' || keys === '\x1b[4~' || keys === 'G') this.#move(ENTRIES.length - 1);
    else if((keys === '\t' || keys === 'p') && previewWidth(this.cols)) this.#enterPreview();
    else if(keys === '\r' || keys === '\t' || keys === '\x1b[C' || keys === 'l') this.focus = 'picker';
    else if(keys === 'm') this.#flipMode();
    else if(keys === 'b') this.#flipSide();
    else if(keys === 'r') resetColor(this.current.name);
    else if(keys === 'R') loadTheme({});
    else if(keys === 's') this.#save();
    else if(keys === 'u') loadTheme(this.#saved);
    else this.note = was;

    if(this.#open) this.draw(true);
    return this.#open;
  }

  /** `m` on a panel row: border (a box on the terminal's background), fill (no border, a background) or both (a box on a background) in turn */
  #flipMode() {
    const type = panelOf(this.current.name);
    if(!type) return void (this.note = 'm: only on a panel row (group panels)');
    setPanelMode(type, { border: 'fill', fill: 'both', both: 'border' }[getPanelMode(type)]);
    this.side = 'border';
    /* the layout of the sample changes with the mode: its cell map and preview are made again */
    this.#map = null;
    this.#cache = null;
  }

  /** `b` on a panel row in `both` mode: the picker edits the border colour or the background colour */
  #flipSide() {
    const type = panelOf(this.current.name);
    if(!type || getPanelMode(type) !== 'both') return void (this.note = 'b: only on a panel row in both mode (m)');
    this.side = this.side === 'border' ? 'fill' : 'border';
  }

  close() {
    if(!this.#open) return;

    this.#open = false;
    clearTimeout(this.#timer);
    this.#timer = null;
    clearTimeout(this.#mouseTimer);
    this.#mouseTimer = null;
    mouseDisable(this.#out);
    if(this.mouseOn) mouseEnable(this.#out);
    this.#ownMouse = false;
    ttyWrite(this.#out, `${CSI}?1007l${CSI}?25h${CSI}?1049l`);
    this.onClose?.();
  }
}

function hsvToRgbForEditor(h, s, v) {
  h = ((h % 360) + 360) % 360;
  s = Math.max(0, Math.min(100, s)) / 100;
  v = Math.max(0, Math.min(100, v)) / 100;

  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let r = 0,
    g = 0,
    b = 0;

  if(h < 60) [r, g, b] = [c, x, 0];
  else if(h < 120) [r, g, b] = [x, c, 0];
  else if(h < 180) [r, g, b] = [0, c, x];
  else if(h < 240) [r, g, b] = [0, x, c];
  else if(h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];

  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}
