/**
 * theme-editor: the colour palette full-screen - a list of the colours with a swatch each, below it the
 * rgbPicker of qjs-modules' terminal widgets for the highlighted one and a sample line. Every edit applies at once
 * (palette.js setColor, the TUI recolours), `s` saves theme.json. Decided in doc/ARCHITECTURE.md, "Theme editor".
 */
import { decodeKeys, pad, stringWidth, truncate, ttyWrite, windowSize } from 'terminal';
import * as terminal from 'terminal';
import { rgbKey, rgbPicker } from 'terminal/widgets';
import { bgSgr } from '../ansi.js';
import { ENTRIES, defaultColor, getColor, hexToRgb, loadTheme, resetColor, rgbToHex, saveTheme, setColor, themeOverrides, SELECT_BG } from '../palette.js';
import { scrollOffset } from './session-browser.js';

const CSI = '\x1b[';
const goto = row => `${CSI}${row};1H`;
const fgSgr = hex => `${CSI}38;2;${hexToRgb(hex).join(';')}m`;
const BACKGROUNDS = new Set(['SELECT_BG', 'MARK_BG', 'CODE_BG']);
export const BELOW = 7;

export const editorHeights = rows => Math.max(3, rows - 2 - BELOW);
export const entryRows = () => {
  const rows = [];
  let group = '';
  ENTRIES.forEach((e, i) => {
    if(e.group !== group) { rows.push({ heading: e.group }); group = e.group; }
    rows.push({ entry: e, index: i });
  });
  return rows;
};
export const rowOf = (rows, index) => rows.findIndex(r => r.index === index);
export const pickerKey = (s, raw) => {
  const k = decodeKeys(raw, true).keys[0]?.key;
  return k ? rgbKey(s, k) : s;
};
export function rowText(entry, { pointer = ' ', width = 80 } = {}) {
  const hex = getColor(entry.name);
  const mark = hex === defaultColor(entry.name) ? ' ' : '*';
  return `${pointer} ${'  '} ${pad(entry.name, Math.min(26, Math.max(10, width - 24)))} ${hex} ${mark}`;
}
export const swatch = hex => `${bgSgr(hex)}  ${CSI}0m`;

export class ThemeEditor {
  #out; #open = false; #saved; #warned = false;
  cols = 80; rows = 24; cursor = 0; offset = 0; channel = 0; focus = 'list'; note = ''; listRows = entryRows();
  constructor({ out, onClose }) { this.#out = out; this.onClose = onClose; this.#saved = themeOverrides(); }
  get current() { return ENTRIES[this.cursor]; }
  get unsaved() { return JSON.stringify(themeOverrides()) !== JSON.stringify(this.#saved); }
  open() { this.#open = true; ttyWrite(this.#out, `${CSI}?1049h${CSI}?1007h${CSI}?25l`); this.resize(); this.draw(); }
  resize() { [this.cols, this.rows] = windowSize(this.#out); this.listRows = entryRows(); this.draw(); }
  frame() {
    const out = []; const height = editorHeights(this.rows);
    out.push(`${CSI}7m${pad(` theme - ${ENTRIES.length} colours${this.unsaved ? ' - unsaved' : ''}`, this.cols)}${CSI}0m`);
    this.offset = scrollOffset(rowOf(this.listRows, this.cursor), this.offset, height, this.listRows.length);
    for(let k = 0; k < height; k++) {
      const row = this.listRows[this.offset + k];
      if(!row) { out.push(''); continue; }
      if(row.heading) out.push(`${CSI}2m ${row.heading}${CSI}0m`);
      else {
        const here = this.cursor === row.index;
        const entry = row.entry;
        const text = rowText(entry, { pointer: here ? '▶' : ' ', width: this.cols });
        const colored = text.replace('  ', swatch(getColor(entry.name)));
        out.push(here ? `${bgSgr(SELECT_BG)}${colored}${CSI}0m` : colored);
      }
    }
    const e = this.current; const hex = getColor(e.name);
    out.push(`${CSI}2m${'─'.repeat(Math.max(0, this.cols - 1))}${CSI}0m`);
    out.push(` ${CSI}2m${e.name}${CSI}0m  ${e.desc}${hex === defaultColor(e.name) ? '' : `  ${CSI}2m(default ${defaultColor(e.name)})${CSI}0m`}`);
    out.push(` ${CSI}2msample${CSI}0m  ${BACKGROUNDS.has(e.name) ? `${bgSgr(hex)} sample ${CSI}0m` : `${fgSgr(hex)}sample${CSI}0m`}`);
    const width = Math.max(8, Math.min(32, this.cols - 12));
    const p = rgbPicker({ rgb: hexToRgb(hex), channel: this.channel }, { width });
    for(const line of p) out.push(`  ${line}`);
    const keys = this.focus === 'picker' ? ' ↑↓ channel · ←→ ±1 (shift ±16) · Home/End 0/255 · ⏎ back' : ' ↑↓ choose · ⏎ edit · r reset · R reset all · s save · u undo · q close';
    out.push(this.note ? `${CSI}33m${this.note}${CSI}0m` : `${CSI}2m${keys}${CSI}0m`);
    return out;
  }
  draw() { ttyWrite(this.#out, this.frame().map((l, i) => `${goto(i + 1)}${CSI}2K${l}`).join('')); }
  #move(to) { this.cursor = Math.max(0, Math.min(ENTRIES.length - 1, to)); this.note = ''; this.draw(); }
  #save() { this.note = saveTheme() ? ' saved to theme.json' : ' error saving'; this.#saved = themeOverrides(); this.draw(); }
  key(keys) {
    if(keys === '\x03' || (keys === 'q' && !this.unsaved)) return this.close(), false;
    if(keys === 'q') { if(this.#warned) return this.close(), false; this.#warned = true; this.note = ' not saved: s saves, q again keeps the colours for this run only, u goes back to the saved ones'; this.draw(); return true; }
    this.#warned = false;
    if(this.focus === 'picker') {
      if(keys === '\r' || keys === '\x1b' || keys === '\t') { this.focus = 'list'; this.draw(); }
      else { const s = pickerKey({ rgb: hexToRgb(getColor(this.current.name)), channel: this.channel }, keys); setColor(this.current.name, rgbToHex(s.rgb)); this.channel = s.channel; this.note = ''; this.draw(); }
    } else {
      if(keys === '\x1b[A' || keys === 'k') this.#move(this.cursor - 1);
      else if(keys === '\x1b[B' || keys === 'j') this.#move(this.cursor + 1);
      else if(keys === '\r' || keys === '\t' || keys === '\x1b[C' || keys === 'l') { this.focus = 'picker'; this.draw(); }
      else if(keys === 'r') { resetColor(this.current.name); this.draw(); }
      else if(keys === 'R') { loadTheme({}); this.draw(); }
      else if(keys === 's') this.#save();
      else if(keys === 'u') { loadTheme(this.#saved); this.draw(); }
      else this.draw();
    }
    return true;
  }
  close() { this.#open = false; ttyWrite(this.#out, `${CSI}?1007l${CSI}?25h${CSI}?1049l`); this.onClose?.(); }
}

export function openThemeEditor() {
  const e = new ThemeEditor({ out: terminal.stdout, onClose: () => {} });
  e.open();
}
