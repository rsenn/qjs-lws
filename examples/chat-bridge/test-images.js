/** tests of images.js that need no browser: names, region, record */
import { freeName, imageRequest, parseRegion, project, readRecord, newestVersion, waitEdit, selectImageTool, goTo } from './images.js';
import { exit } from 'std';
import { setTimeout as later } from 'os';

await 0; /* qjsm ends silently with status 0 on a throw before the first await */

let failed = 0;
const check = (name, ok) => ok || (failed++, console.log('FAIL', name));
const throws = f => {
  try {
    f();
  } catch(e) {
    return true;
  }
  return false;
};

check('free name', freeName('a', () => false) == 'a');
check('taken name', freeName('a', n => n == 'a' || n == 'a-2') == 'a-3');
check('region', parseRegion('0,0.5,0.25,0.5').join() == '0,0.5,0.25,0.5');
for(const bad of ['1,2', '0,0,0,1', '0.5,0,0.6,1', 'a,0,1,1', '-0.1,0,1,1']) check(`region ${bad}`, throws(() => parseRegion(bad)));
const edit = imageRequest(['image-edit', 'p.txt', 'o'], '0,0,1,1');
check('edit request', edit.promptFile == 'p.txt' && edit.out == 'o' && edit.region.length == 4);
check('get request', imageRequest(['image-get', 'o']).promptFile === null);
for(const [words, region] of [[['image', 'o']], [['image-get', 'p', 'o']], [['imagine', 'o']], [['image', 'p', 'o'], '0,0,1,1']]) check(`request ${words}`, throws(() => imageRequest(words, region)));
const styled = imageRequest(['image', 'p', 'o'], null, 'a.png,b.jpg');
check('references', styled.refs.join() == 'a.png,b.jpg' && imageRequest(['image', 'p', 'o']).refs.length == 0);
check('references of get', throws(() => imageRequest(['image-get', 'o'], null, 'a.png')));
const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1e-6);
const tilted = [10, 20, 110, 0, 110, 220, 10, 200];
check('perspective corners', near(project(tilted, 0, 0), [10, 20]) && near(project(tilted, 1, 0), [110, 0]) && near(project(tilted, 1, 1), [110, 220]) && near(project(tilted, 0, 1), [10, 200]));
/* the centre of a trapezoid lies where its diagonals cross, nearer the short side */
check('perspective centre', near(project(tilted, 0.5, 0.5), [55, 110]));
check('flat rectangle', near(project([0, 0, 200, 0, 200, 100, 0, 100], 0.25, 0.5), [50, 50]));
check('no record', throws(() => readRecord('/nonexistent/x.jpeg')));


/* a page whose editor picture goes through `sources`, the last one stays */
const page = (...sources) => ({ limitNotice: async () => null, cdp: { eval: async () => (sources.length > 1 ? sources.shift() : sources[0]) } });
const waited = chat => waitEdit(chat, 'old', { timeout: 0.2, interval: 5 }).then(() => 'new', e => e.code);
check('edit done', (await waited(page('old', '', 'new'))) == 'new');
check('edit not shown', (await waited(page('old'))) == 'reply_timeout');
check('edit still loading', (await waited(page(''))) == 'reply_timeout');


/* an editor with `ahead` versions in its redo history */
const history = ahead => {
  const editor = { at: 0, limitNotice: async () => null };
  editor.cdp = {
    eval: async e => {
      if(e.includes('name=redo]') && e.endsWith('=== false')) return editor.at < ahead;
      if(e.includes('name=redo]')) return void editor.at++;
      return `picture ${editor.at}`;
    }
  };
  return editor;
};
for(const ahead of [0, 2]) {
  const editor = history(ahead);
  await newestVersion(editor, { wait: 20, interval: 5 });
  check(`redo ${ahead}`, editor.at == ahead);
}

/* the tool is picked in the page's menu, which here answers only from the press `from` on */
globalThis.setTimeout ??= later;
globalThis.PointerEvent ??= globalThis.MouseEvent ??= class {
  constructor(type) {
    this.type = type;
  }
};
const toolPage = (from, { disabled = false, signedOut = false } = {}) => {
  const page = { presses: 0, open: false, tag: false };
  const icon = () => ({});
  const plus = { querySelector: icon, dispatchEvent: e => e.type == 'click' && (page.open = ++page.presses >= from) };
  const entry = { querySelector: icon, getAttribute: () => String(disabled), dispatchEvent: e => e.type == 'click' && (page.tag = true) };
  const document = {
    querySelector: s => ((s.includes('ServiceLogin') ? signedOut : page.tag) ? {} : null),
    querySelectorAll: s => (s.includes('menuitemcheckbox') ? (page.open ? [entry] : []) : [plus]),
  };
  const soon = f => later(f, 0);
  return Object.assign(page, { cdp: { eval: async e => new Function('document', 'setTimeout', `return (${e})`)(document, soon) } });
};
const slow = toolPage(3);
await selectImageTool(slow);
check('tool on the third press', slow.tag && slow.presses == 3);
let why = '';
await selectImageTool(toolPage(9)).catch(e => (why = e.message));
check('tool never', why.includes('no menu entry') && why.includes('nothing sent'));
await selectImageTool(toolPage(1, { disabled: true }), 1).catch(e => (why = e.message));
check('tool disabled', why.includes('disabled') && why.includes('nothing sent'));
const out = toolPage(1, { disabled: true, signedOut: true });
check('signed out', (await selectImageTool(out).catch(e => e.kind)) == 'login' && !out.tag);

/* a chat that does not open with its picture, checked before anything is sent */
const shownPage = shown => ({ waitInput: async () => {}, cdp: { send: async () => ({}), eval: async () => shown } });
const openCode = (shown, wait = 20) => goTo(shownPage(shown), 'https://gemini.google.com/app/abc123', { wait, interval: 5 }).then(() => 'ok', e => e.code);
check('chat opens', (await openCode({ href: 'https://gemini.google.com/u/1/app/abc123?x', picture: true })) == 'ok');
check('sent home', (await openCode({ href: 'https://gemini.google.com/app', picture: false })) == 'chat_not_found');
check('no picture', (await openCode({ href: 'https://gemini.google.com/app/abc123', picture: false })) == 'chat_not_found');

console.log(failed ? `${failed} failed` : 'ok');
exit(failed ? 1 : 0);
