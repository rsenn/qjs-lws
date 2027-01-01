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

/* a tab that keeps its elements and empties those off screen. From the second step on the site adds older ones */
function keeper() {
  const turn = el => ({ role: el % 2 ? 'assistant' : 'user', content: `t${el}`, el });
  let dom = [10, 11, 12, 13];
  return {
    at: 2,
    steps: 0,
    site: { keeps: true },
    async scroll(by) {
      if(by === undefined) return true;
      if(++this.steps >= 2 && dom[0] > 0) {
        dom = [dom[0] - 2, dom[0] - 1, ...dom];
        this.at += 2;
      }
      const was = this.at;
      this.at = Math.max(0, this.at - 1);
      return was != this.at;
    },
    async readTurns() {
      return dom.map((el, i) => ({ ...turn(el), content: i >= this.at && i < this.at + 2 ? `t${el}` : '' }));
    },
  };
}

(async () => {
  const kept = keeper();
  const own = await olderTurns(kept, await kept.readTurns(), () => false, { loadedOnly: true });
  assert.equal(own.map(t => t.content).join(), 't10,t11,t12,t13');
  assert.equal(kept.steps, 2);
  console.log('ok   older history the site adds to its elements is not followed');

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
