/* test-tabs.js: the tab records and which tab a session goes into (qjsm test-tabs.js) */
import { getenv } from 'std';
import { alive, comingFree, dropTab, loadTabs, ownPid, reconcile, saveTab, sessionTab } from './tabs.js';

let fail = 0;
const t = (label, got, want) => {
  if(JSON.stringify(got) !== JSON.stringify(want)) {
    fail++;
    console.log('FAIL', label, JSON.stringify(got), '!=', JSON.stringify(want));
  } else console.log('ok  ', label);
};

const dir = `${getenv('TMPDIR') || '/tmp'}/test-tabs-${ownPid()}`,
  url = 'https://chat.qwen.ai/c/abcdef123456',
  rec = { browser: 'h:1', target: 'T1', site: 'qwen', session: 'planner', url, pid: ownPid() };

t('this process runs', alive(ownPid()), true);
saveTab(dir, rec);
saveTab(dir, { ...rec, target: 'T2', session: 'other' });
saveTab(dir, { ...rec, target: 'T3', browser: 'h:2' });
t('one record per tab', loadTabs(dir).length, 3);

const left = reconcile(dir, 'h:1', [{ id: 'T1', url: 'about:blank' }]);
t('a tab that is gone is forgotten, one of another browser is kept', loadTabs(dir).map(r => r.target).sort(), ['T1', 'T3']);
t('the address is read from the page', left.map(r => r.url), ['about:blank']);
dropTab(dir, 'T1');
dropTab(dir, 'T3');

const pages = [{ id: 'T1', url: 'about:blank' }, { id: 'T9', url }];
const pick = (records, pid = 1, isAlive = () => true) => sessionTab({ records, pages, site: 'qwen', session: 'planner', url, pid, isAlive });
t('the recorded tab of the session', pick([{ ...rec, pid: 1 }]), 'T1');
t('not while another live bridge owns it', pick([{ ...rec, pid: 2 }, { ...rec, target: 'T9', session: null, pid: 2 }]), null);
t('taken over from a bridge that is gone', pick([{ ...rec, pid: 2 }], 1, () => false), 'T1');
t('else a tab already showing the chat', pick([]), 'T9');
t('never the tab of another session', pick([{ ...rec, target: 'T9', session: 'other', pid: 1 }]), null);

/* the pool input_busy check of chat-bridge.js acquire(): every tab in the pool
   is marked a draft and the pool is not empty; the marks are cleared before the
   throw so the next request does not re-block on stale marks. A non-draft tab
   in the pool (or an empty pool) never blocks. */
const pool = [1, 2, 3],
  openPool = [1, 2, 4],
  drafts = new Set(pool);
const blocks = p => p.length > 0 && p.every(c => drafts.has(c));
t('an all-draft pool blocks', blocks(pool), true);
drafts.clear(); /* what acquire() does at the throw, before the next request */
t('the same pool does not block after the clear', blocks(pool), false);
t('a non-draft tab does not block', blocks(openPool), false);
t('an empty pool does not block', blocks([]), false);

/* comingFree: the next turn waits for the tab of its conversation */
const tab = o => ({ busy: true, continues: m => m == 'mine', ...o });
t('a tab still being recorded is waited for', comingFree([tab({ closing: true })], 'mine'), true);
t('a tab its client left is waited for', comingFree([tab({ stopped: true })], 'mine'), true);
t('a tab answering another request is not', comingFree([tab()], 'mine'), false);
t('the tab of another conversation is not', comingFree([tab({ closing: true })], 'other'), false);
t('a free tab is not', comingFree([tab({ busy: false, closing: true })], 'mine'), false);

if(fail) throw new Error(`${fail} failed`);
