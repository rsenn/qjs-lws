/** the z.ai site entry and the model menu match it relies on: qjsm test-site-zai.js */
import { menuEntry } from './chat.js';
import { chatId } from './chat-name.js';
import { ZAI } from './site-zai.js';
import { exit } from 'std';

let failed = 0;
const eq = (got, want, what) => {
  if(got !== want) {
    failed++;
    console.log(`FAIL ${what}: ${got} != ${want}`);
  }
};

const menu = ['GLM-5.4', 'GLM-5.3-Flash', 'GLM-5.3'];

eq(menuEntry(menu, 'GLM-5.3'), 2, 'the exact name before a longer one');
eq(menuEntry(menu, 'glm-5.3-flash'), 1, 'case does not matter');
eq(menuEntry(menu, 'flash'), 1, 'a part of a name');
eq(menuEntry(menu, 'glm-4'), -1, 'no such model');
eq(ZAI.models.includes(ZAI.pick.default), true, 'the default is a listed model');
for(const m of ZAI.models) eq(menu[menuEntry(menu, m)], m, `listed model ${m}`);
eq(ZAI.auto, false, 'kept out of auto routing');
/* the page gets the function as source text */
eq((0, eval)(`(${menuEntry})`)(menu, 'GLM-5.3'), 2, 'from its source');
eq(chatId(ZAI.chat.replace('{id}', 'sess_04df6ba3-6a9e')), 'sess_04df6ba3-6a9e', 'chat id of its URL');
eq(new URL(ZAI.home).hostname, ZAI.host, 'home is on the host');

console.log(failed ? `${failed} failed` : 'all passed');
exit(failed ? 1 : 0);
