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
 * [title, [[keys, what], ...]]: `keys` are alternatives separated by ", ", a pair joined with " / " is two
 * actions (first key first action, second key second action).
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
      ['Esc, Ctrl-C', 'cancel the running request (a lone Esc with nothing running is ignored)'],
      ['Esc Esc', 'on an empty line, quit'],
      ['Ctrl-X Ctrl-S', 'send the typed prompt now: it goes ahead of the queue and cancels the running request'],
      ['Shift-Tab, Alt-Tab', 'cycle the mode: plan, auto, manual, edits'],
      ['Ctrl-O', 'show or hide everything the model gets and says (verbose)'],
    ],
  ],
  [
    'Screen',
    [
      ['PgUp, PgDn', 'scroll the transcript back and forth'],
      ['Mouse wheel', 'scroll the transcript (Shift-drag selects text; /mouse off gives the terminal its selection back)'],
      ['Ctrl-L', 'clear the transcript'],
    ],
  ],
  [
    'Split pane',
    [
      ['F2 / Shift-F2', 'next / previous view (off, diff, git, status, net)'],
      ['Alt-1, Alt-2, Alt-3, Alt-4', 'diff, git, status, net'],
      ['Alt-0 / Alt-\\', 'turn the pane off / on or off'],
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
      ['Shift-↑, Shift-↓, J, K', 'lists with rows: mark a range from where it started'],
      ['Space, a, c', 'lists with rows: mark the row, mark all, clear the marks'],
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
      ['r, R', 'reset this colour, reset all'],
      ['s, u', 'save to theme.json, go back to the saved colours'],
      ['q', 'close (asks once when there are unsaved changes)'],
    ],
  ],
];

/* the sections whose title contains `filter` (case-insensitive); all of them without one */
const pick = filter => (filter ? KEY_SECTIONS.filter(([title]) => title.toLowerCase().includes(String(filter).toLowerCase())) : KEY_SECTIONS);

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
