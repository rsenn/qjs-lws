/* openTab() opens its tab in the browser the site is in, not the first one */
import { openTab } from './browser.js';
import { exit } from 'std';

const sent = [];
const browser = key => ({
  key,
  json: async () => ({ webSocketDebuggerUrl: 'ws://x/devtools/browser/1' }),
  ws: u => u.replace('//x/', `//${key}/`),
  tabs: async () => [{ id: `${key}-tab` }],
});
const main = browser('main'),
  second = browser('second');
const bridge = {
  browser: name => (name == 'gemini' ? second : main),
  attach: async tab => ({ tab, cdp: { close() {} } }),
};
const connect = () => ({ open: async url => sent.push(url), send: async method => (sent.push(method), { targetId: 'second-tab' }), close() {} });

let failed = 0;
const check = (ok, what) => (console.log(`${ok ? 'ok' : 'FAIL'} ${what}`), ok || failed++);

const tab = await openTab(bridge, { home: 'https://gemini.google.com/app' }, undefined, connect);
check(sent[0] == 'ws://second/devtools/browser/1', 'connects to the browser gemini is in');
check(tab.chat.tab.id == 'second-tab', 'takes the tab from that browser');
await tab.close();
check(sent.at(-1) == 'Target.closeTarget', 'closes the tab');
exit(failed ? 1 : 0);
