/** opens the inspector in the Chrome on PORT, expands each conversation, prints the history: qjsm inspect-expand.js PORT URL.
    With a third argument `tree` it prints the chats of the tree of tabs instead,
    with `log` the CDP pane */
import { fetch } from '../../../lib/fetch.js';
import { setTimeout } from 'os';
import { exit, puts } from 'std';
import { CDP } from '../cdp.js';

const [port, url, what] = scriptArgs.slice(1);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const tab = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })).json();
const cdp = new CDP();
await cdp.open(tab.webSocketDebuggerUrl);

async function until(expression) {
  for(let i = 0; i < 150; i++, await sleep(200)) {
    const v = await cdp.eval(expression);
    if(v) return v;
  }
  throw new Error(`never true: ${expression}`);
}

if(what == 'tree') {
  puts((await until(`[...document.querySelectorAll('.tree li')].map(e => e.textContent).filter(t => t != 'reading').join(' | ')`)) + '\n');
  cdp.close();
  exit(0);
}
if(what == 'log') {
  puts((await until(`/Runtime/.test(document.getElementById('log-cdp')?.textContent) && 'Runtime'`)) + '\n');
  cdp.close();
  exit(0);
}
await until(`document.querySelector('button.toggle') !== null`);
await cdp.eval(`for(let i = 0; i < document.querySelectorAll('button.toggle').length; i++) document.querySelectorAll('button.toggle')[i].click()`);
puts(await until(`!document.getElementById('main').textContent.includes('reading') && [...document.querySelectorAll('td.history')].map(e => e.textContent).join(' ')`) + '\n');
cdp.close();
exit(0);
