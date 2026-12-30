/*
 * scrollback.js against a stub tab: the older turns are collected, and an interrupted tab is left at once
 */
import assert from 'assert';
import * as std from 'std';
import { olderTurns } from './scrollback.js';

/* a tab showing two of `n` turns, one scroll step moves by one; it is interrupted after `stopAt` steps */
function tab(n, stopAt = Infinity) {
  const all = Array.from({ length: n }, (_, key) => ({ role: key % 2 ? 'assistant' : 'user', content: `t${key}`, key }));
  return {
    at: n - 2,
    steps: 0,
    stopped: false,
    site: {},
    async scroll(by) {
      if(by === undefined) {
        this.at = n - 2;
        return true;
      }
      const was = this.at;
      this.at = Math.max(0, Math.min(n - 2, this.at + Math.sign(by)));
      if(++this.steps >= stopAt) this.stopped = true;
      return was != this.at;
    },
    async readTurns() {
      return all.slice(this.at, this.at + 2);
    },
  };
}

(async () => {
  const whole = tab(5);
  assert.equal((await olderTurns(whole, await whole.readTurns(), () => false)).map(t => t.content).join(), 't0,t1,t2,t3,t4');
  console.log('ok   the whole chat is collected');

  const gone = tab(100, 2);
  let code = null;
  await olderTurns(gone, await gone.readTurns(), () => false).catch(e => (code = e.code));
  assert.equal(code, 'client_closed');
  assert.equal(gone.steps, 2);
  assert.equal(gone.at, 98);
  console.log('ok   an interrupted tab is not scrolled further and shows its newest turns');
})().catch(e => {
  console.log(`FAIL ${e.message}`);
  std.exit(1);
});
