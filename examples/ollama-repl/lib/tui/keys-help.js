/**
 * keys-help: every keyboard shortcut of ollama-repl in one table, and the two ways to show it: text for `/keys`
 * and markdown for the README. Decided in doc/ARCHITECTURE.md, "Keyboard help and the context menu".
 *
 * The table is the source: README.md holds keysMarkdown() between `<!-- keys:begin -->` and `<!-- keys:end -->`
 * (tests/test-keys-help.js checks it), `/keys` prints keysText(). A key that is added or changed in chat-repl.js,
 * the base REPL, the pager, the session browser, the theme editor or a dialog is changed here in the same change.
 *
 * ```js
 * console.log(keysText({ filter: 'split', color: true }));
 * ```
 */
import { pad, stringWidth, wrap } from 'terminal';
import { style } from 'terminal/style';

/**
 * [title, [[keys, what, items?], ...]]: `keys` are alternatives separated by ", ", a pair joined with " / " is two
 * actions (first key first action, second key second action).
 *
 * `items` makes the row appear in the context menu: a list of `{ label, run, shortcut?, when? }`. `run` is a command
 * line that starts with "/" (submitted as typed) or `{ key }`, the raw bytes to feed as if typed. `shortcut` is what
 * the menu shows in parentheses (none: the command itself is the label). `when` is 'running' or 'idle': the item is
 * greyed out in the other state. Rows without `items` (the input-line editing keys) stay out of the menu.
 */
export const KEY_SECTIONS = [
  [
    'Input line',
    [
      ['Enter', 'send the line; while a request runs, queue it behind it'],
      ['Alt-Enter, Ctrl-J', 'new line without sending (the input grows to several rows)'],
      ['←, →, Ctrl-B, Ctrl-F', 'move by a character'],
      ['Ctrl-←, Ctrl-→, Alt-B, Alt-F', 'move by a word'],
      ['Home, Ctrl-A / End, Ctrl-E', 'start / end of the line'],
      ['↑, ↓, Ctrl-P, Ctrl-N', 'earlier / later line of the history'],
      ['Ctrl-R / Ctrl-S', 'search the history backward / forward'],
      ['Tab', 'complete a command or a file name'],
      ['Backspace, Ctrl-H / Delete', 'delete the character before / after the cursor'],
      ['Ctrl-K / Alt-K', 'delete to the end / to the start of the line'],
      ['Alt-D', 'delete the next word'],
      ['Ctrl-U', 'delete the whole line'],
      ['Ctrl-Y', 'insert what was deleted last'],
      ['Ctrl-T / Alt-T', 'swap two characters / two words'],
      ['Alt-U / Alt-L', 'upper / lower case the word'],
      ['Ctrl-Q', 'insert the next key as it is'],
      ['Ctrl-D', 'delete the character under the cursor; on an empty line quit'],
    ],
  ],
  [
    'Running a request',
    [
      ['Esc, Ctrl-C', 'cancel the running request (a lone Esc with nothing running is ignored)', [{ label: 'Cancel the request', run: { key: '\x03' }, shortcut: 'Esc', when: 'running' }]],
      ['Esc Esc', 'on an empty line, quit', [{ label: 'Quit', run: '/quit', shortcut: 'Esc Esc' }]],
      ['Ctrl-X Ctrl-S', 'send the typed prompt now: it goes ahead of the queue and cancels the running request', [{ label: 'Send the prompt now', run: { key: '\x18\x13' }, shortcut: 'C-x C-s', when: 'running' }]],
      ['Shift-Tab, Alt-Tab', 'cycle the mode: plan, auto, manual, edits', [{ label: 'Next mode', run: { key: '\x1b[Z' }, shortcut: 'S-Tab' }]],
      ['Ctrl-O', 'show or hide everything the model gets and says (verbose)', [{ label: 'Verbose on/off', run: { key: '\x0f' }, shortcut: 'C-o' }]],
    ],
  ],
  [
    'Screen',
    [
      ['PgUp, PgDn', 'scroll the transcript back and forth'],
      ['Mouse wheel', 'scroll the transcript (Shift-drag selects text; /mouse off gives the terminal its selection back)'],
      ['Right click, Alt-M, Ctrl-X then m', 'open the context menu over the transcript: the actions of this table (arrows and Enter, the underlined letter or a click choose, Esc closes; what needs a running request is greyed out while idle)'],
      ['Ctrl-L', 'clear the transcript', [{ label: 'Clear the transcript', run: { key: '\x0c' }, shortcut: 'C-l' }]],
    ],
  ],
  [
    'Commands with a screen of their own',
    [
      ['/theme', 'edit the colours full-screen (see Theme editor below)', [{ label: 'Theme editor', run: '/theme' }]],
      ['/sessions', 'browse the saved sessions (see Session browser below)', [{ label: 'Sessions', run: '/sessions' }]],
      ['/keys [WORD]', 'this table; a word shows only the sections whose title contains it', [{ label: 'Keyboard shortcuts', run: '/keys' }]],
    ],
  ],
  [
    'Split pane',
    [
      ['F2 / Shift-F2', 'next / previous view (off, diff, git, status, net)', [{ label: 'Next pane view', run: '/split next', shortcut: 'F2' }, { label: 'Previous pane view', run: '/split prev', shortcut: 'S-F2' }]],
      ['Alt-1, Alt-2, Alt-3, Alt-4', 'diff, git, status, net', [{ label: 'Pane: diff', run: '/split diff', shortcut: 'M-1' }, { label: 'Pane: git', run: '/split git', shortcut: 'M-2' }, { label: 'Pane: status', run: '/split status', shortcut: 'M-3' }, { label: 'Pane: net', run: '/split net', shortcut: 'M-4' }]],
      ['Alt-0 / Alt-\\', 'turn the pane off / on or off', [{ label: 'Pane off', run: '/split off', shortcut: 'M-0' }]],
      ['Alt-PgUp, Alt-PgDn', 'scroll the pane instead of the transcript'],
      ['Ctrl-X then d, g, s, n, o, Tab', 'diff, git, status, net, off, next view (where the terminal does not pass the keys above)'],
    ],
  ],
  [
    'Questions (approvals, /model next ...)',
    [
      ['↑, ↓, Enter', 'choose and confirm'],
      ['PgUp, PgDn', 'move a page in a long list'],
      ['1 .. 9', 'the option with that number'],
      ['y / n, Esc Esc, Ctrl-C', 'the first / the last option'],
      ['v', 'show the whole change in the pager'],
      ['typing', 'in a list of models: filter the rows (Esc Esc clears the filter first)'],
    ],
  ],
  [
    'Full-screen views (/view, /model health, ...)',
    [
      ['↑, ↓, j, k', 'one line'],
      ['PgUp, PgDn, b, Space', 'one page'],
      ['Home, End, g, G', 'start, end'],
      ['Mouse wheel', '3 lines'],
      ['q, Esc Esc, Ctrl-C', 'back'],
      ['Shift-↑↓/PgUp/PgDn/Home/End, J, K', 'lists with rows: mark a range from where it started (also in a filter)'],
      ['Space, a, Ctrl-A, c', 'lists with rows: mark the row, mark all visible rows, clear the marks'],
      ['Click, Shift/Ctrl-click, drag', 'lists with rows: cursor to the row, extend the range, toggle the row, mark a range'],
      ['Enter, e', '/model health: use the marked models, explore them again'],
      ['←, →, f, /', 'lists with rows: focus a column header; typing filters the rows on that column'],
    ],
  ],
  [
    'Session browser (/sessions)',
    [
      ['↑, ↓, j, k, PgUp, PgDn, Home, End', 'move'],
      ['Enter, l', 'load the session'],
      ['i', 'inspect it (the whole conversation in the pager)'],
      ['q, Esc Esc, Ctrl-C', 'back'],
    ],
  ],
  [
    'Theme editor (/theme)',
    [
      ['↑, ↓, j, k, PgUp, PgDn, Home, End', 'choose a colour in the list'],
      ['Enter, →, l', 'edit the colour with the sliders (↑ ↓ channel, ← → 1, Shift 16, Home / End 0 / 255, Enter back)'],
      ['Tab, p', 'with the sample screen beside the list (112 columns or more): move a cell cursor in it; arrows move, Enter picks the colour of the cell, Esc back'],
      ['Mouse', 'click a sample cell or a list row to select its colour, click a slider to set it, wheel scrolls the list'],
      ['m', 'on a panel row (group panels): border (a box on the terminal background) or fill (no border, a background); each mode keeps its colour'],
      ['r, R', 'reset this colour, reset all'],
      ['s, u', 'save to theme.json, go back to the saved colours'],
      ['q', 'close (asks once when there are unsaved changes)'],
    ],
  ],
];

/* the sections whose title contains `filter` (case-insensitive); all of them without one */
const pick = filter => (filter ? KEY_SECTIONS.filter(([title]) => title.toLowerCase().includes(String(filter).toLowerCase())) : KEY_SECTIONS);

/**
 * the items of the context menu, in table order: `{ group, label, run, shortcut, when }` (see KEY_SECTIONS); `group`
 * is the section title, the menu draws a separator where it changes
 *
 * @returns {object[]}
 */
export const menuItems = () => KEY_SECTIONS.flatMap(([group, rows]) => rows.flatMap(([, , items = []]) => items.map(it => ({ group, ...it }))));

/** the titles of the sections, for the error line of a filter that matches nothing */
export const keySectionTitles = () => KEY_SECTIONS.map(([title]) => title);

/**
 * the table as text: a title per section, the keys padded into a column, the description after it.
 *
 * @param {object} [o]
 * @param {string} [o.filter]  only the sections whose title contains it
 * @param {boolean} [o.color]  keys and titles in colour (SGR); plain when false
 * @param {string} [o.keyColor]  '#rrggbb' of the keys
 * @param {number} [o.width]  the columns the text may use: a description that does not fit continues on the lines below it, under itself; no limit without it
 * @returns {string}
 */
export function keysText({ filter, color = false, keyColor = '#2dd4bf', width: max = 0 } = {}) {
  const sections = pick(filter);
  const out = [];

  for(const [title, rows] of sections) {
    const width = Math.min(34, Math.max(...rows.map(([k]) => stringWidth(k))));

    if(out.length) out.push('');
    out.push(color ? style(title, { bold: true }) : title);

    for(const [keys, what] of rows) {
      const k = stringWidth(keys) > width ? keys : pad(keys, width);
      const lines = max > 0 ? wrap(what, Math.max(20, max - 4 - stringWidth(k))) : [what];

      out.push(`  ${color ? style(k, { fg: keyColor }) : k}  ${lines[0]}`);
      for(const more of lines.slice(1)) out.push(`  ${' '.repeat(stringWidth(k))}  ${more}`);
    }
  }

  return out.join('\n');
}

/* the keys cell of the README: alternatives each in code; a cell that says "/" or "then" is one piece of code */
const keyCell = keys => (/ \/ | then /.test(keys) ? `\`${keys}\`` : keys.split(', ').map(k => `\`${k}\``).join(', '));

/** the table as markdown for the README: a heading and a two-column table per section */
export function keysMarkdown() {
  return KEY_SECTIONS.map(([title, rows]) => [`#### ${title}`, '', '| Keys | What it does |', '| --- | --- |', ...rows.map(([keys, what]) => `| ${keyCell(keys)} | ${what} |`)].join('\n')).join('\n\n');
}
