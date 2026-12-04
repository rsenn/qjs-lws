/* test-keys-help.js: the keyboard table (lib/tui/keys-help.js) is well formed, /keys text fits, and the README block
   is the table as markdown. UPDATE=1 qjsm tests/test-keys-help.js rewrites the README block. */
import { loadFile, open } from 'std';
import { stringWidth, stripAnsi } from 'terminal';
import { KEY_SECTIONS, keySectionTitles, keysMarkdown, keysText, menuItems } from '../lib/tui/keys-help.js';

const check = (what, ok) => {
  if(!ok) throw new Error(`test-keys-help: ${what}`);
};

/* the table */
check('sections', KEY_SECTIONS.length >= 6 && new Set(keySectionTitles()).size === KEY_SECTIONS.length);
check('rows are [keys, what, items?] with text', KEY_SECTIONS.every(([t, rows]) => t && rows.length && rows.every(r => (r.length === 2 || (r.length === 3 && Array.isArray(r[2]))) && r[0].trim() && r[1].trim())));
check('no key listed twice in a section', KEY_SECTIONS.every(([, rows]) => new Set(rows.map(r => r[0])).size === rows.length));
check('no pipe in a cell (it would break the markdown)', KEY_SECTIONS.every(([, rows]) => rows.every(r => !r[0].includes('|') && !r[1].includes('|'))));

/* the keys that chat-repl.js binds are in the table */
const chat = loadFile(new URL('../lib/tui/chat-repl.js', import.meta.url).pathname);
const all = KEY_SECTIONS.flatMap(([, rows]) => rows.map(r => r[0])).join(' ');
for(const [needle, key] of [["'\\x0f'", 'Ctrl-O'], ["'\\x1b[Z'", 'Shift-Tab'], ["'\\x1b\\t'", 'Alt-Tab'], ["'\\x18'", 'Ctrl-X'], ["'\\x1b\\\\'", 'Alt-\\'], ["'\\x1b[5;3~'", 'Alt-PgUp'], ["'\\x1b0'", 'Alt-0'], ["'\\x1bm'", 'Alt-M']])
  if(chat.includes(`this.commands[${needle}]`)) check(`${key} is in the table`, all.includes(key));

/* text */
const text = keysText();
check('text has every title and key', KEY_SECTIONS.every(([t, rows]) => text.includes(t) && rows.every(r => text.includes(r[0]))));
check('plain text has no escapes', stripAnsi(text) === text);
check('colour only adds escapes', stripAnsi(keysText({ color: true })) === text);
check('filter keeps the matching sections', keysText({ filter: 'SPLIT' }).startsWith('Split pane') && !keysText({ filter: 'split' }).includes('Input line'));
check('filter without a match is empty', keysText({ filter: 'nonesuch' }) === '');

/* wrapped to a width: nothing is lost, every line fits, a continuation sits under its description */
const narrow = keysText({ width: 60 });
check('wrapped lines fit', narrow.split('\n').every(l => stringWidth(l) <= 60));
check('wrapping keeps every word', narrow.replace(/\s+/g, ' ') === keysText({ width: 60 }).replace(/\s+/g, ' ') && KEY_SECTIONS.every(([, rows]) => rows.every(r => r[1].split(' ').every(w => narrow.includes(w)))));
check('a continuation is indented under the description', narrow.split('\n').some(l => /^ {20,}\S/.test(l)));

/* the context menu items: each has a label and an action (a "/" command or raw keys), a known `when`, no duplicates */
const items = menuItems();
check('menu has items', items.length >= 12 && items.every(it => it.group && it.label));
check('menu actions', items.every(it => (typeof it.run === 'string' ? /^\/\w/.test(it.run) : typeof it.run?.key === 'string' && it.run.key.length > 0)));
check('menu when', items.every(it => it.when === undefined || it.when === 'running' || it.when === 'idle'));
check('menu labels are unique', new Set(items.map(it => it.label)).size === items.length);
check('menu skips editing keys', !items.some(it => it.group === 'Input line'));

/* the README block */
const readme = new URL('../README.md', import.meta.url).pathname;
const src = loadFile(readme);
const [begin, end] = ['<!-- keys:begin -->', '<!-- keys:end -->'];
const a = src.indexOf(begin);
const b = src.indexOf(end);
check('README has the markers', a >= 0 && b > a);

const want = `${begin}\n${keysMarkdown()}\n${end}`;
if(src.slice(a, b + end.length) !== want) {
  if(process.env.UPDATE) {
    const f = open(readme, 'w');
    f.puts(src.slice(0, a) + want + src.slice(b + end.length));
    f.close();
    console.log('test-keys-help: README block rewritten');
  } else check('README block differs from the table: run UPDATE=1 qjsm tests/test-keys-help.js', false);
}

console.log('test-keys-help: ok');
