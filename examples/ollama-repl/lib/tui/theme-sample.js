/**
 * theme-sample: the sample screen of the theme editor - a fixed set of lines made with the real functions of
 * look.js, markdown.js and rawcolor.js, so that every colour the REPL uses shows up in a place where it is used.
 * Decided in doc/ARCHITECTURE.md, "Theme editor: pick a colour from a preview".
 *
 * ```js
 * const lines = sampleLines(100);   // strings with SGR, none wider than 100 cells
 * ```
 *
 * Nothing is written here. look.js returns plain text when stdout is not a tty (`piped`), so the lines only carry
 * colour on a terminal; run tests with `script -qec "qjsm tests/test-theme-sample.js" /dev/null`.
 */
import { pad, stringWidth, truncate } from 'terminal';
import { style } from 'terminal/style';
import { bgSgr } from '../ansi.js';
import { gradientRule, highlight, meter, note, numberedDiff, panel, remoteMark, remoteText, replyMark, statusWord, toolLine, toolResult } from '../look.js';
import { MarkdownStream } from './markdown.js';
import { TYPES, legendChip } from './net-pane.js';
import { colorContent, colorJson, colorMeta, colorReasoning, fg, paint } from './rawcolor.js';
import { BORDER, CORAL, CYAN, FUCHSIA, GREY, HEADER, HINT, MARK_BG, MUTED, OK, SELECT_BG, SLATE, SPENT, TOOL_COLORS, WHITE } from '../palette.js';

const RESET = '\x1b[0m';

/* the tool calls of the sample: one per kind, so every TOOL_COLORS entry has a line */
const TOOLS = {
  read_file: { path: 'lib/look.js' },
  list_directory: { path: 'lib/tui' },
  grep: { pattern: 'onThemeChange', path: 'lib' },
  write_file: { path: 'notes/theme.md' },
  edit_file: { path: 'lib/palette.js' },
  insert_above: { path: 'lib/palette.js' },
  run_command: { command: 'grep -rn "STOPS" lib | sort -u > /tmp/stops.txt && echo "done" $HOME' },
  ask_user: { question: 'overwrite lib/palette.js?' },
  for_each: { items: ['a.js', 'b.js', 'c.js'], task: 'add a header comment' },
  spawn_agent: { task: 'summarise TODO.md' },
};

const REPLY = [
  '## Theme editor',
  'Changes apply at once; see `palette.js` and **TODO.md** for the rest.',
  '- [x] live recolour',
  '- [ ] named themes',
  '> a quote from the design doc',
  '```js',
  '// the colour of a fence',
  'const name = "teal"; // 3 retries',
  'return null;',
  '```',
];

const REASONING = ['Let me look at `palette.js` first.', '1. read the file', '2. change "ACCENT" to 3 values', '```js', 'const x = "a" + 1;', '```'];

/* a row of the editor's list: the text on a background that fills `width` cells */
const row = (bg, text, width) => `${bgSgr(bg)}${pad(text, width)}${RESET}`;

/** a line clipped to `width` cells; the reset at its end is kept */
const clip = (line, width) => (stringWidth(line) > width ? `${truncate(line, width)}${RESET}` : line);

/**
 * the sample screen as lines of text with SGR sequences, none wider than `width` cells
 *
 * @param {number} [width]  columns the sample may use
 * @returns {string[]}
 */
export function sampleLines(width = 80) {
  const w = Math.max(20, width);
  const out = [];
  const add = text => out.push(...String(text).split('\n'));

  add(gradientRule(w, 'ollama-repl'));
  add('');
  add(panel('about', `${highlight('lib/look.js  4.2 KB  1200 tokens  3.4s  12 files → ok')}`, w));
  add('');

  for(const [name, args] of Object.entries(TOOLS)) add(toolLine(name, args));
  add(toolResult('error: no such file'));
  add(toolResult('12 files, 340 tokens, 1.2 KB'));
  add(numberedDiff('edit_file', { old_string: 'ACCENT', new_string: 'STOPS[0]' }, 'a\nACCENT\nb', false));
  add('');

  for(const kind of ['info', 'ok', 'warn', 'skip']) add(note(`${kind}: lib/look.js changed in 3 places`, kind));
  add(`${remoteMark()} ${remoteText('a line over the control socket')}`);
  add('');

  const md = new MarkdownStream();
  add(`${replyMark()}${md.push(`${REPLY.join('\n')}\n`).replace(/\n$/, '')}`);
  add('');

  add(
    panel(
      'request #3',
      [paint(fg(HEADER), 'headers'), colorMeta('status 200\nmodel qwen\nelapsed 3.4s'), colorMeta('status 404'), colorMeta('status 503'), paint(fg(HINT), '… 12 earlier lines · /view 3 shows all'), colorReasoning(REASONING.join('\n'))].join('\n'),
      w,
      { border: BORDER },
    ),
  );
  /* one panel per panel type (palette.js PANEL_TYPES), the net cards as a row of chips: the types of panel the theme edits */
  for(const [type, title, body] of [['thinking', '◌ reasoning', 'Let me look at the palette first.'], ['tool', '⚙ read_file · running', 'lib/look.js'], ['request', '→ qwen · 3 messages', 'POST /v1/chat/completions'], ['error', '⎿ read_file result', 'error: no such file'], ['warn', '⚠ every keyless provider is exhausted', 'asking for a new exit address …'], ['info', 'quota', 'plenty left']])
    add(panel(title, body, w, { type }));
  const kinds = Object.keys(TYPES);
  add(kinds.slice(0, 4).map(legendChip).join(' '));
  add(kinds.slice(4).map(legendChip).join(' '));
  add(colorJson('{"model": "qwen", "n": 3, "stream": true, "stop": null}'));
  add(colorContent('plain content of a tool result'));
  add('');

  add(row(SELECT_BG, ' ▸ selected row', Math.min(w, 30)));
  add(row(MARK_BG, ' ✓ marked row', Math.min(w, 30)));
  add(`${statusWord('ok')} ${statusWord('down')} ${statusWord('pending')}  ${meter(0.4, 10)} ${meter(0.9, 10)}`);
  add([['OK', OK], ['MUTED', MUTED], ['SPENT', SPENT], ['SLATE', SLATE], ['GREY', GREY], ['CYAN', CYAN], ['FUCHSIA', FUCHSIA], ['WHITE', WHITE], ['CORAL', CORAL]].map(([n, c]) => style(n, { fg: c })).join(' '));

  return out.map(l => clip(l, w));
}

/** the tool kinds the sample shows (the test checks it against TOOL_COLORS) */
export const SAMPLE_TOOLS = Object.keys(TOOLS);
export { TOOL_COLORS };
