/**
 * theme-cellmap: which palette entry coloured each cell of the theme editor's sample screen.
 * Decided in doc/ARCHITECTURE.md, "Theme editor: pick a colour from a preview".
 *
 * The terminal owns its screen and cannot be read back, so the sample (theme-sample.js) is rendered once with every
 * entry set to a unique marker colour; the SGR of that render is parsed (sgrLines of qjs-modules) and every marker is
 * turned back into its entry. Two entries with the same real colour stay apart, which a lookup by colour could not do.
 *
 * ```js
 * const map = cellMap(100);
 * ENTRIES[entryAt(map, 4, 10)]?.name;   // the entry of the cell at row 4, column 10
 * ```
 */
import { sgrLines } from 'terminal/sgr';
import { style } from 'terminal/style';
import { ENTRIES, PANEL_TYPES, getPanelMode, loadTheme, themeOverrides } from '../palette.js';
import { sampleLines } from './theme-sample.js';

/** the marker of entry `i`: '#0000' and i + 1 in two hex digits (0 stays free, so no entry is black) */
export const marker = i => `#0000${(i + 1).toString(16).padStart(2, '0')}`;

/** the most entries a marker can name */
export const MAX_ENTRIES = 255;

/**
 * the entry index of a marker colour, -1 for any other colour.
 *
 * A gradient blends the three STOPS markers, which differ by one in the blue channel, so a blended cell is the marker
 * of the nearest stop: it maps to STOPS.0, STOPS.1 or STOPS.2 without a special rule.
 */
export function entryOfColor(c) {
  const m = typeof c == 'string' && /^#0000([\da-f]{2})$/.exec(c);
  const i = m ? parseInt(m[1], 16) - 1 : -1;
  return i >= 0 && i < ENTRIES.length ? i : -1;
}

/**
 * renders the sample at `width` with every entry a marker and maps the cells.
 *
 * The markers go in with loadTheme() (one change event: look.js, markdown.js and rawcolor.js cache SGR strings and
 * re-derive them on it) and the colours that were set go back the same way, even when the sample throws.
 *
 * @param {number} width
 * @returns {{ width: number, rows: { ch: string, w: number, fg: number, bg: number }[][] }}  fg and bg are entry indexes, -1 for none
 */
export function cellMap(width) {
  if(ENTRIES.length > MAX_ENTRIES) throw new RangeError(`cellMap: ${ENTRIES.length} entries, markers hold ${MAX_ENTRIES}`);

  const saved = themeOverrides();
  let lines;

  /* a panel entry has two colours (`both` mode shows both) and a mode: both sides carry the marker and the modes stay as they are */
  const markers = Object.fromEntries(ENTRIES.flatMap((e, i) => (e.name.startsWith('PANEL.') ? [[e.name, marker(i)], [`${e.name}.border`, marker(i)], [`${e.name}.fill`, marker(i)]] : [[e.name, marker(i)]])));
  for(const t of PANEL_TYPES) markers[`PANEL.${t.name}.mode`] = getPanelMode(t.name);
  loadTheme(markers);
  try {
    lines = sampleLines(width);
  } finally {
    loadTheme(saved);
  }

  const rows = sgrLines(lines.join('\n')).map(row => row.map(c => ({ ch: c.ch, w: c.w, fg: entryOfColor(c.fg), bg: entryOfColor(c.bg) })));
  return { width, rows };
}

/**
 * the entry of the cell at `row` and `col` (0-based, columns in cells, so a wide character spans two): its
 * foreground, else its background; -1 when the cell has neither marker or lies outside the sample.
 */
export function entryAt(map, row, col) {
  let at = 0;

  for(const c of map.rows[row] ?? []) {
    if(col < at + c.w || (c.w === 0 && col === at)) return c.fg >= 0 ? c.fg : c.bg;
    at += c.w;
  }

  return -1;
}

/** the set of entry indexes the map shows */
export function usedEntries(map) {
  const used = new Set();

  for(const row of map.rows)
    for(const c of row) {
      if(c.fg >= 0) used.add(c.fg);
      if(c.bg >= 0) used.add(c.bg);
    }

  return used;
}

/** the first row of the map that shows entry `i` (foreground or background), -1 when none does */
export const firstRowOf = (map, i) => map.rows.findIndex(row => row.some(c => c.fg === i || c.bg === i));

/* a row of cells as SGR text: one style() per run of cells with the same attributes */
function cellsToSgr(cells) {
  let out = '';
  let run = '';
  let cur = null;
  const key = c => `${c.fg}|${c.bg}|${+!!c.bold}${+!!c.dim}${+!!c.italic}${+!!c.underline}${+!!c.inverse}${+!!c.strike}`;
  const flush = () => {
    if(run) out += style(run, cur);
    run = '';
  };

  for(const c of cells) {
    const k = key(c);

    if(k !== (cur && key(cur)) && c.w > 0) {
      flush();
      cur = c;
    }

    run += c.ch;
  }

  flush();
  return out;
}

/**
 * the sample at `width` in its real colours, the cells that entry `mark` colours underlined (no underline for -1) and
 * the cell under the cell cursor in reverse video.
 * `map` is cellMap(width): the cell of the real render and of the marker render are the same cell.
 *
 * @param {number} width
 * @param {{ rows: object[][] }} map
 * @param {number} [mark]  entry index
 * @param {{ row: number, k: number }|null} [cursor]  row of the sample and index of the cell in it
 * @returns {string[]}
 */
export function previewLines(width, map, mark = -1, cursor = null) {
  const real = sgrLines(sampleLines(width).join('\n'));

  return real.map((row, r) => {
    const marks = map.rows[r];
    const same = marks && marks.length === row.length;
    return cellsToSgr(
      row.map((c, k) => {
        if(cursor && cursor.row === r && cursor.k === k) c = { ...c, inverse: !c.inverse };
        return mark >= 0 && same && (marks[k].fg === mark || marks[k].bg === mark) ? { ...c, underline: true } : c;
      }),
    );
  });
}

/** the entry of the cell `k` of row `row` (foreground, else background), -1 for none */
export const entryOfCell = (map, row, k) => {
  const c = map.rows[row]?.[k];
  return !c ? -1 : c.fg >= 0 ? c.fg : c.bg;
};

/** the cell cursor's start: the first cell of entry `i`, else the first cell of the sample */
export function firstCellOf(map, i) {
  const row = firstRowOf(map, i);
  if(row < 0) return { row: 0, k: 0 };
  return { row, k: Math.max(0, map.rows[row].findIndex(c => c.fg === i || c.bg === i)) };
}
