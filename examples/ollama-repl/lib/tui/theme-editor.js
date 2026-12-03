/**
 * theme-editor: the colour palette full-screen - a list of the colours with a swatch each, below it the
 * rgbPicker of qjs-modules' terminal widgets for the highlighted one and a sample line. Every edit applies at once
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
import { rgbKey, rgbPicker } from 'terminal/widgets';
import { bgSgr } from '../ansi.js';
import { ENTRIES, defaultColor, getColor, hexToRgb, loadTheme, resetColor, rgbToHex, saveTheme, setColor, themeOverrides, SELECT_BG } from '../palette.js';
import { scrollOffset } from './session-browser.js';
import { cellMap, entryAt, entryOfCell, firstCellOf, firstRowOf, previewLines } from './theme-cellmap.js';

const syncWrite = terminal.syncOutput ?? ttyWrite;
const CSI = '\x1b[';
const goto = row => `${CSI}${row};1H`;
const fgSgr = hex => `${CSI}38;2;${hexToRgb(hex).join(';')}m`;

/** the entries that colour a background: the sample shows them as one */
const BACKGROUNDS = new Set(['SELECT_BG', 'MARK_BG', 'CODE_BG']);

/** rows below the list: rule, description, sample, the picker's 3 sliders and its preview */
export const BELOW = 7;

/** the list's width when the preview sits beside it, and the narrowest terminal that has room for both */
export const LIST_WIDTH = 50;
export const WIDE_COLS = 112;

/** the width of the preview beside the list: 0 on a terminal too narrow for it */
export const previewWidth = cols => (cols >= WIDE_COLS ? Math.min(120, cols - LIST_WIDTH - 2) : 0);

/** the width of the picker's sliders */
export const pickerWidth = cols => Math.max(8, Math.min(32, cols - 12));

/** rows of the screen -> the list's height: the header and the key line take 2, `BELOW` the picker (3 rows at least) */
export const editorHeights = rows => Math.max(3, rows - 2 - BELOW);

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
 * the picker's state after a key as the line editor delivers it (a raw string): rgbKey() of the decoded key.
 *
 * @param {{rgb: number[], channel: number}} state
 * @param {string} raw    e.g. '\x1b[C' (right), '\x1b[1;2C' (shift-right)
 * @returns {{rgb: number[], channel: number}}
 */
export function pickerKey(state, raw) {
  const key = decodeKeys(raw, true).keys[0]?.key;
  return key ? rgbKey(state, key) : state;
}

/** what the list shows for one entry: the pointer, a swatch, the name, the hex and a * when it was changed (no colour) */
export function rowText(entry, { pointer = ' ', width = 80 } = {}) {
  const hex = getColor(entry.name);
  const mark = hex === defaultColor(entry.name) ? ' ' : '*';
  return `${pointer} ${'  '} ${pad(entry.name, Math.min(26, Math.max(10, width - 24)))} ${hex} ${mark}`;
}

/** the colour of an entry as the editor draws its swatch: a background of two cells */
export const swatch = hex => `${bgSgr(hex)}  ${CSI}0m`;

const pointerColor = `${CSI}1;93m`;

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
  channel = 0;
  note = '';
  previewTop = 0;
  cell = { row: 0, k: 0 };
  #map = null;
  #ownMouse = false;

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

  /** whether the colours differ from what theme.json holds */
  get unsaved() {
    return JSON.stringify(themeOverrides()) !== JSON.stringify(this.#saved);
  }

  open() {
    this.#open = true;
    ttyWrite(this.#out, `${CSI}?1049h${CSI}?1007h${CSI}?25l`);
    if(!this.mouseOn) {
      mouseEnable(this.#out);
      this.#ownMouse = true;
    }
    this.resize();
    return this;
  }

  resize() {
    [this.cols, this.rows] = windowSize(this.#out);
    this.draw();
  }

  /** the screen as rows of text, without cursor movement */
  frame() {
    const { cols, rows } = this;
    const height = editorHeights(rows);
    const side = previewWidth(cols);
    const listCols = side ? LIST_WIDTH : cols;
    const e = this.current;
    const hex = getColor(e.name);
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
      const preview = this.#preview(side, height);
      for(let k = 0; k < height; k++) out[1 + k] = `${truncate(out[1 + k], LIST_WIDTH)}${' '.repeat(Math.max(0, LIST_WIDTH - stringWidth(truncate(out[1 + k], LIST_WIDTH))))} ${preview[k] ?? ''}`;
    }

    out.push(`${CSI}2m${'─'.repeat(Math.max(0, cols - 1))}${CSI}0m`);
    out.push(` ${CSI}2m${e.name}${CSI}0m  ${e.desc}${hex === defaultColor(e.name) ? '' : `  ${CSI}2m(default ${defaultColor(e.name)})${CSI}0m`}`);

    const text = 'The quick brown fox jumps over 42 lazy dogs';
    out.push(` ${CSI}2msample${CSI}0m  ${BACKGROUNDS.has(e.name) ? `${bgSgr(hex)} ${text} ${CSI}0m` : `${fgSgr(hex)}${text}${CSI}0m`}`);

    const width = pickerWidth(cols);
    for(const line of rgbPicker({ rgb: hexToRgb(hex), channel: this.channel }, { width })) out.push(`  ${line}`);

    const keys =
      this.focus === 'preview'
        ? ' ←↑↓→ PgUp PgDn Home End move · ⏎ select the colour of this cell · Esc back to the list'
        : this.focus === 'picker' ? ' ↑↓ channel · ←→ ±1 (shift ±16) · Home/End 0/255 · ⏎ back to the list' : ` ↑↓ PgUp PgDn Home End choose · ⏎ edit${previewWidth(cols) ? ' · Tab/p/click preview' : ''} · r reset · R reset all · s save · u undo · q close`;
    out.push(this.note ? `${CSI}33m${this.note}${CSI}0m` : `${CSI}2m${keys}${CSI}0m`);
    return out.map(l => truncate(l, cols));
  }

  /* `height` rows of the sample, its top scrolled so that the selected entry's first cell shows; the map is made again
     only when the width changes (the entry of a cell does not depend on the colours) */
  #preview(width, height) {
    if(this.#map?.width !== width) this.#map = cellMap(width);

    const lines = previewLines(width, this.#map, this.cursor, this.focus === 'preview' ? this.cell : null);
    const at = this.focus === 'preview' ? this.cell.row : firstRowOf(this.#map, this.cursor);

    if(at >= 0 && (at < this.previewTop || at >= this.previewTop + height)) this.previewTop = this.focus === 'preview' ? Math.max(0, at - Math.floor(height / 2)) : at - 1;
    this.previewTop = Math.max(0, Math.min(this.previewTop, lines.length - height));
    return lines.slice(this.previewTop, this.previewTop + height).map(l => truncate(l, width));
  }

  draw() {
    const lines = this.frame();
    const out = lines.map((l, i) => `${goto(i + 1)}${CSI}2K${l}`).join('');
    (this.sync ? syncWrite : ttyWrite)(this.#out, out);
  }

  /* a mouse key on a slider of the picker (rgbPicker's lines start at column 3, two cells of indent) */
  #slider(key, row) {
    const next = rgbKey({ rgb: hexToRgb(getColor(this.current.name)), channel: this.channel }, key, { row, col: 3, width: pickerWidth(this.cols) });
    this.channel = next.channel;
    setColor(this.current.name, rgbToHex(next.rgb));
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
   * when over the picker; the left button selects the entry of a preview cell or of a list row, or sets a slider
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
    const onPicker = m.y >= pickerRow && m.y < pickerRow + 3;
    this.note = '';

    if(m.action === 'wheel') {
      if(onPicker) {
        this.#slider(key, pickerRow);
      } else this.#move(this.cursor + (m.button === 'wheelup' ? -3 : 3));
    } else if(m.button === 'left' && m.action === 'press') {
      if(onPicker) {
        this.#slider(key, pickerRow);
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

    if(this.#open) this.draw();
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
      return this.close(), false;
    }
    this.#warned = false;

    if(this.focus === 'preview') this.#previewKey(keys, was);
    else if(this.focus === 'picker') {
      if(keys === '\r' || keys === '\x1b' || keys === '\x1b\x1b' || keys === 'q') this.focus = 'list';
      else {
        const next = pickerKey({ rgb: hexToRgb(getColor(this.current.name)), channel: this.channel }, keys);
        this.channel = next.channel;
        setColor(this.current.name, rgbToHex(next.rgb));
      }
    } else if(keys === '\x1b[A' || keys === 'k') this.#move(this.cursor - 1);
    else if(keys === '\x1b[B' || keys === 'j') this.#move(this.cursor + 1);
    else if(keys === '\x1b[5~' || keys === 'b') this.#move(this.cursor - Math.max(1, editorHeights(this.rows) - 1));
    else if(keys === '\x1b[6~' || keys === ' ') this.#move(this.cursor + Math.max(1, editorHeights(this.rows) - 1));
    else if(keys === '\x1b[H' || keys === '\x1b[1~' || keys === 'g') this.#move(0);
    else if(keys === '\x1b[F' || keys === '\x1b[4~' || keys === 'G') this.#move(ENTRIES.length - 1);
    else if((keys === '\t' || keys === 'p') && previewWidth(this.cols)) this.#enterPreview();
    else if(keys === '\r' || keys === '\t' || keys === '\x1b[C' || keys === 'l') this.focus = 'picker';
    else if(keys === 'r') resetColor(this.current.name);
    else if(keys === 'R') loadTheme({});
    else if(keys === 's') this.#save();
    else if(keys === 'u') loadTheme(this.#saved);
    else this.note = was;

    if(this.#open) this.draw();
    return this.#open;
  }

  close() {
    if(!this.#open) return;

    this.#open = false;
    if(this.#ownMouse) mouseDisable(this.#out);
    this.#ownMouse = false;
    ttyWrite(this.#out, `${CSI}?1007l${CSI}?25h${CSI}?1049l`);
    this.onClose?.();
  }
}
