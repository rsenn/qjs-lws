import { notice, switched, noticed, newState, relax, sent, refused, nextSendAt, maxChars, view, Limits, START } from './limits.js';
import { deleteCheck, deleteError } from './chat-delete.js';
import { exit } from 'std';

let failed = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) == JSON.stringify(want);
  if(!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` (${JSON.stringify(got)})`}`);
};

check('too fast', notice('a\nYou are sending messages too quickly. Please slow down.')?.kind, 'too_fast');
check('too long', notice('The message is too long. Please shorten it.')?.kind, 'too_long');
check('no notice', notice('You have reached your daily message limit'), null);
check('switched', switched(['a'], ['a', "You've been switched to a smaller model."], 'hi', 'ho'), true);
check('switched in the reply', switched([], ['I switched to a different model'], 'hi', 'I switched to a different model'), false);
check('cut', noticed({ prompt: 'x'.repeat(100), shown: 'x'.repeat(40) }).extra.sent, { chars: 100, read_chars: 40, truncated: true });
check('whole', noticed({ prompt: 'hello there', shown: 'hello there' }).extra, {});
check('unreadable', noticed({ prompt: 'x'.repeat(100), shown: null }).extra, {});

let s = newState();
check('nothing learned: no cap, no gap', [maxChars(s), nextSendAt(s, 0)], [null, null]);
check('site cap', maxChars(s, 500), 500);
sent(s, 1000, 100);
refused(s, 'too_long', { chars: 3000, now: 110 });
check('length halfway to the last good', s.max_chars.value, 2000);
sent(s, 1900, 200);
check('raised after 90 %', s.max_chars.value, 2500);

refused(s, 'too_fast', { now: 300 });
check('gap doubled', [s.gap_s.value, s.blocked], [2 * START.gap_s, 'too_fast']);
sent(s, 10, 330);
check('a wide send keeps the gap', s.gap_s.value, 20);
check('next send', nextSendAt(s, 331), 350);
sent(s, 10, 350);
check('lowered after a close send', s.gap_s.value, 19);

s = newState();
for(const t of [10, 20, 30]) sent(s, 5, t);
refused(s, 'rate_limit', { now: 40, retry: 3600 });
check('window is the count', [s.window.limit, s.window.seconds, s.reset_at, s.blocked], [3, 3600, 3640, 'quota']);
relax(s, 40 + 3 * 3600);
check('window relaxed, block over', [s.window.limit, s.blocked], [4, null]);

s = newState();
check('start values', (({ max_chars, gap_s, next_send_at }) => [max_chars.value, max_chars.source, gap_s.value, next_send_at])(view(s, 'x', 'default', undefined, 0)), [START.max_chars, 'start', START.gap_s, null]);

const stats = { data: {}, save() {} };
const l = new Limits(stats, { clock: () => 1000000 });
const e = { kind: 'rate_limit', retry: 60 };
l.failed('a', e, 10);
check('reset_at', e.reset_at, 1060);

const rec = { site: 'deepseek', url: 'https://chat.deepseek.com/a/chat/s/abc123' };
check('confirm', deleteCheck(rec, 'nope12')?.code, 'confirm_mismatch');
check('unsupported', deleteCheck({ site: 'qwen', url: 'https://chat.qwen.ai/c/abc123' }, 'abc123')?.code, 'delete_unsupported');
check('allowed', deleteCheck(rec, 'abc123'), null);
check('no address', deleteCheck({ site: 'deepseek' }, 'abc123')?.code, 'chat_not_found');
check('refused', deleteError('the chat holds images the bridge made, it is never deleted').code, 'delete_refused');
check('not listed', deleteError('no chat "abc" in the sidebar').code, 'chat_not_found');
check('failed', deleteError('the chat is still in the sidebar after the delete').code, 'delete_failed');

exit(failed ? 1 : 0);
