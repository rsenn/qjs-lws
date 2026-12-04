/**
 * menu: a context menu in the style of tmux's pane menu, as pure functions (no I/O, nothing ollama-repl specific
 * apart from the palette entries it paints with, so it can move to qjs-modules' terminal/widgets later).
 * Decided in doc/ARCHITECTURE.md, "Keyboard help and the context menu".
 *
 * ```js
 * const model = menuModel(availableItems(menuItems(), { running: false }));
 * const box = menuLines(model, { cursor: firstEnabled(model), title: 'ollama-repl' });
 * // box.lines: strings with SGR, box.width, box.height; box.rows[y]: the item index of a line or -1
 * const r = menuKey(model, cursor, '\x1b[B');   // { cursor, action: 'choose' | 'close' | undefined, item }
 * const hit = menuHit(box, at, x, y);           // the item index under a screen cell, -1 border, undefined outside
 * ```
 *
 * Items are `{ label, shortcut?, group?, disabled?, run? }`; a `group` that differs from the one before puts a
 * separator between them, `{ separator: true }` does the same by hand. Whatever else an item holds (`run`) is passed
 * through to the caller untouched.
 */
import { pad, stringWidth, truncate } from 'terminal';
import { bgSgr } from '../ansi.js';
import { BORDER, HINT, MUTED, SELECT_BG } from '../palette.js';

const CSI = '\x1b[';
const RESET = `${CSI}0m`;
const fgSgr = hex => `${CSI}38;2;${[1, 3, 5].map(k => parseInt(hex.slice(k, k + 2), 16)).join(';')}m`;

/**
 * the items with `disabled` set from the state of the REPL: an item with `when: 'running'` needs a running request,
 * one with `when: 'idle'` needs none
 *
 * @param {object[]} items
 * @param {{running?: boolean}} [state]
 */
export const availableItems = (items, { running = false } = {}) => items.map(it => ({ ...it, disabled: it.disabled || (it.when === 'running' && !running) || (it.when === 'idle' && running) }));

/**
 * the menu as the code works on it: separators where the group changes, a hotkey per item (the first letter of the
 * label that no earlier item took)
 *
 * @param {object[]} items
 * @returns {{rows: object[], items: object[]}}  rows: items and `{ separator: true }` in drawing order; items: the
 *   selectable ones with `index` (position among them), `hotkey` and `hotAt` (its position in the label)
 */
export function menuModel(items) {
  const rows = [];
  const flat = [];
  const used = new Set();
  let group;

  for(const it of items) {
    if(it.separator) {
      if(rows.length && !rows[rows.length - 1].separator) rows.push({ separator: true });
      continue;
    }

    if(rows.length && group !== undefined && it.group !== group && !rows[rows.length - 1].separator) rows.push({ separator: true });
    group = it.group;

    const label = String(it.label);
    let hotAt = -1;

    for(const pass of [0, 1]) {
      for(let i = 0; i < label.length && hotAt < 0; i++) {
        const ch = label[i].toLowerCase();
        if(!/[a-z0-9]/.test(ch) || used.has(ch)) continue;
        if(pass === 0 && i > 0 && label[i - 1] !== ' ') continue; // the first letter of a word first
        hotAt = i;
      }
    }

    const entry = { ...it, label, index: flat.length, hotkey: hotAt >= 0 ? label[hotAt].toLowerCase() : '', hotAt };
    if(hotAt >= 0) used.add(entry.hotkey);
    flat.push(entry);
    rows.push(entry);
  }

  while(rows.length && rows[rows.length - 1].separator) rows.pop();
  return { rows, items: flat };
}

/** the index of the first item that can be chosen, -1 when none can */
export const firstEnabled = model => model.items.findIndex(it => !it.disabled);

/* the label with its hotkey underlined, cut to `width` cells */
function labelText(it, width) {
  const text = stringWidth(it.label) > width ? truncate(it.label, width) : it.label;
  if(it.hotAt < 0 || it.hotAt >= text.length || it.disabled) return text;
  return `${text.slice(0, it.hotAt)}${CSI}4m${text[it.hotAt]}${CSI}24m${text.slice(it.hotAt + 1)}`;
}

/**
 * the menu as a box of lines
 *
 * @param {{rows: object[], items: object[]}} model  from menuModel()
 * @param {object} [o]
 * @param {number} [o.cursor]   index of the item the cursor is on (-1 none)
 * @param {string} [o.title]    shown in the top border
 * @param {number} [o.maxWidth] the box is never wider (cells)
 * @param {number} [o.maxHeight] the box is never taller (lines): a longer menu shows a window of its rows that
 *   follows the cursor, with an arrow in the border where rows are hidden
 * @param {number} [o.first]  the first row the window showed last time (pass back `first` of the result)
 * @returns {{lines: string[], width: number, height: number, rows: number[], first: number}}  `rows[y]` is the item
 *   index drawn on line y, -1 for borders and separators
 */
export function menuLines(model, { cursor = -1, title = '', maxWidth = 60, maxHeight = Infinity, first = 0 } = {}) {
  const items = model.items;
  const labelW = Math.max(0, ...items.map(it => stringWidth(it.label)));
  const keyW = Math.max(0, ...items.map(it => (it.shortcut ? stringWidth(`(${it.shortcut})`) : 0)));
  const inner = Math.min(Math.max(8, maxWidth - 2), Math.max(labelW + (keyW ? keyW + 2 : 0) + 2, stringWidth(title) + 4));
  const border = fgSgr(BORDER);
  const lines = [];
  const rowOf = [];

  /* the window of rows: as many as fit, moved only as far as the cursor needs */
  const size = Math.max(1, Math.min(model.rows.length, maxHeight - 2));
  const at = model.rows.findIndex(r => !r.separator && r.index === cursor);
  let from = Math.max(0, Math.min(first, model.rows.length - size));
  if(at >= 0 && at < from) from = at;
  if(at >= from + size) from = at - size + 1;
  const more = n => (n > 0 ? n : 0);
  const above = more(from);
  const below = more(model.rows.length - from - size);

  const t = title ? ` ${truncate(title, inner - 6)} ` : '';
  lines.push(`${border}┌${t}${'─'.repeat(inner - stringWidth(t) - (above ? 2 : 0))}${above ? '▲ ' : ''}┐${RESET}`);
  rowOf.push(-1);

  for(const row of model.rows.slice(from, from + size)) {
    if(row.separator) {
      lines.push(`${border}├${'─'.repeat(inner)}┤${RESET}`);
      rowOf.push(-1);
      continue;
    }

    const sel = row.index === cursor && !row.disabled;
    const key = row.shortcut ? `(${row.shortcut})` : '';
    const room = inner - 2 - (keyW ? keyW + 2 : 0);
    const label = labelText(row, room);
    const gap = inner - 2 - stringWidth(label.replace(/\x1b\[\d+m/g, '')) - stringWidth(key);
    const paint = row.disabled ? fgSgr(MUTED) : sel ? `${bgSgr(SELECT_BG)}${CSI}1m` : '';
    const keyText = key && !row.disabled && !sel ? `${fgSgr(HINT)}${key}${RESET}${paint}` : key;
    const body = ` ${label}${' '.repeat(Math.max(0, gap))}${keyText} `;
    const shown = body;

    lines.push(`${border}│${RESET}${paint}${shown}${RESET}${border}│${RESET}`);
    rowOf.push(row.index);
  }

  lines.push(`${border}└${'─'.repeat(inner - (below ? 2 : 0))}${below ? '▼ ' : ''}┘${RESET}`);
  rowOf.push(-1);
  return { lines, width: inner + 2, height: lines.length, rows: rowOf, first: from };
}

/**
 * where the box goes: at the anchor, moved up and left as far as needed to lie inside the screen area
 *
 * @param {{width: number, height: number}} box
 * @param {{x: number, y: number}} at  the cell the menu was asked for (1-based)
 * @param {number} cols  columns the box may use
 * @param {number} rows  rows the box may use (the transcript area)
 * @returns {{x: number, y: number}}  top-left cell, 1-based
 */
export const placeMenu = (box, at, cols, rows) => ({ x: Math.max(1, Math.min(at.x, cols - box.width + 1)), y: Math.max(1, Math.min(at.y, rows - box.height + 1)) });

/**
 * what is under a screen cell
 *
 * @param {{width: number, height: number, rows: number[]}} box
 * @param {{x: number, y: number}} at  top-left cell of the box (placeMenu)
 * @returns {number|undefined}  the item index, -1 on a border or separator, undefined outside the box
 */
export function menuHit(box, at, x, y) {
  if(x < at.x || x >= at.x + box.width || y < at.y || y >= at.y + box.height) return undefined;
  if(x === at.x || x === at.x + box.width - 1) return -1;
  return box.rows[y - at.y];
}

/* the next item from `from` in direction `dir` that can be chosen; stays where it is when there is none */
function step(model, from, dir) {
  const n = model.items.length;
  for(let i = 1; i <= n; i++) {
    const k = (((from + dir * i) % n) + n) % n;
    if(!model.items[k].disabled) return k;
  }
  return from;
}

/**
 * a key pressed while the menu is open
 *
 * @param {{rows: object[], items: object[]}} model
 * @param {number} cursor
 * @param {string} key  the raw bytes of the key
 * @returns {{cursor: number, action?: 'choose'|'close', item?: object}}
 */
export function menuKey(model, cursor, key) {
  const items = model.items;
  const at = items[cursor];

  switch (key) {
    case '\x1b[A':
    case '\x1bOA':
    case '\x10': // Ctrl-P
      return { cursor: step(model, cursor < 0 ? 0 : cursor, -1) };
    case '\x1b[B':
    case '\x1bOB':
    case '\x0e': // Ctrl-N
      return { cursor: step(model, cursor, 1) };
    case '\x1b[H':
    case '\x1bOH':
    case '\x1b[1~':
    case '\x1b[7~':
    case '\x1b[5~':
      return { cursor: step(model, -1, 1) };
    case '\x1b[F':
    case '\x1bOF':
    case '\x1b[4~':
    case '\x1b[8~':
    case '\x1b[6~':
      return { cursor: step(model, 0, -1) };
    case '\r':
    case '\n':
      return at && !at.disabled ? { cursor, action: 'choose', item: at } : { cursor };
    case '\x1b':
    case '\x03':
      return { cursor, action: 'close' };
  }

  const hot = items.find(it => it.hotkey && it.hotkey === key.toLowerCase() && key.length === 1);
  if(hot && !hot.disabled) return { cursor: hot.index, action: 'choose', item: hot };
  return { cursor };
}

/** the escape sequences that draw `lines` with their top-left corner at (x, y), the cursor put back afterwards */
export const drawBox = (lines, x, y) => `\x1b7${lines.map((l, i) => `${CSI}${y + i};${x}H${l}`).join('')}\x1b8`;
