/**
 * theme-editor: the colour palette full-screen - a list of the colours with a swatch each, below it the
 * rgbPicker of qjs-modules' terminal widgets for the highlighted one and a sample line. Every edit applies at once
 * (palette.js setColor, the TUI recolours), `s` saves theme.json. Decided in doc/ARCHITECTURE.md, "Theme editor".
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
import { decodeKeys, pad, stringWidth, truncate, ttyWrite, windowSize } from 'terminal';
import * as terminal from 'terminal';
import { rgbKey, rgbPicker } from 'terminal/widgets';
import { bgSgr } from '../ansi.js';
import { ENTRIES, defaultColor, getColor, hexToRgb, loadTheme, resetColor, rgbToHex, saveTheme, setColor, themeOverrides, SELECT_BG } from '../palette.js';
import { scrollOffset } from './session-browser.js';

const syncWrite = terminal.syncOutput ?? ttyWrite;
const CSI = '\x1b[';
const goto = row => `${CSI}${row};1H`;
const fgSgr = hex => `${CSI}38;2;${hexToRgb(hex).join(';')}m`;

/** the entries that colour a background: the sample shows them as one */
const BACKGROUNDS = new Set(['SELECT_BG', 'MARK_BG', 'CODE_BG']);

/** rows below the list: rule, description, sample, the picker's 3 sliders and its preview */
export const BELOW = 7;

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

  /**
   * @param {object} o
   * @param {FILE} o.out
   * @param {() => void} [o.onClose]
   * @param {(cols: number, label: string) => string} [o.header]
   * @param {boolean} [o.sync]
   */
  constructor({ out, onClose, header, sync = false }) {
    this.#out = out;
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
        const text = rowText(entry, { pointer: here ? '▶' : ' ', width: cols });
        /* the text is: pointer, space, two cells for the swatch, space, name ...; the pointer and the swatch get colour */
        const colored = `${here ? `${pointerColor}▶${CSI}0m` : ' '} ${swatch(getColor(entry.name))}${text.slice(4)}`;
        const cur = bgSgr(SELECT_BG);
        line = here ? `${cur}${colored.replaceAll(`${CSI}0m`, `${CSI}0m${cur}`)}${' '.repeat(Math.max(0, cols - 1 - stringWidth(text)))}${CSI}0m` : colored;
      }
      out.push(line);
    }

    out.push(`${CSI}2m${'─'.repeat(Math.max(0, cols - 1))}${CSI}0m`);
    out.push(` ${CSI}2m${e.name}${CSI}0m  ${e.desc}${hex === defaultColor(e.name) ? '' : `  ${CSI}2m(default ${defaultColor(e.name)})${CSI}0m`}`);

    const text = 'The quick brown fox jumps over 42 lazy dogs';
    out.push(` ${CSI}2msample${CSI}0m  ${BACKGROUNDS.has(e.name) ? `${bgSgr(hex)} ${text} ${CSI}0m` : `${fgSgr(hex)}${text}${CSI}0m`}`);

    const width = Math.max(8, Math.min(32, cols - 12));
    for(const line of rgbPicker({ rgb: hexToRgb(hex), channel: this.channel }, { width })) out.push(`  ${line}`);

    const keys =
      this.focus === 'picker' ? ' ↑↓ channel · ←→ ±1 (shift ±16) · Home/End 0/255 · ⏎ back to the list' : ' ↑↓ PgUp PgDn Home End choose · ⏎ edit · r reset · R reset all · s save · u undo · q close';
    out.push(this.note ? `${CSI}33m${this.note}${CSI}0m` : `${CSI}2m${keys}${CSI}0m`);
    return out.map(l => truncate(l, cols));
  }

  draw() {
    const lines = this.frame();
    const out = lines.map((l, i) => `${goto(i + 1)}${CSI}2K${l}`).join('');
    (this.sync ? syncWrite : ttyWrite)(this.#out, out);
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

    if(this.focus === 'picker') {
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
    ttyWrite(this.#out, `${CSI}?1007l${CSI}?25h${CSI}?1049l`);
    this.onClose?.();
  }
}
