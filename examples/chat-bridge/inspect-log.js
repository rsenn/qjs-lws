/** the log events behind the three panes of the inspector, doc/INSPECT.md */
import { setTap } from './log.js';

const KEEP = 500,
  CUT = 4000,
  WATCHED_MS = 5000;

export class LogPanes {
  #seq = 0;
  #asked = -Infinity;
  #panes = { cdp: [], http: [], other: [] };

  constructor(clock = Date.now) {
    this.clock = clock;
  }

  event(category, line) {
    const list = this.#panes[category] ?? this.#panes.other,
      text = line.trimEnd();
    list.push({ seq: ++this.#seq, text: text.length > CUT ? `${text.slice(0, CUT)} ... (${text.length} characters)` : text });
    if(list.length > KEEP) list.shift();
  }

  watched() {
    return this.clock() - this.#asked < WATCHED_MS;
  }

  /* the events after number `after` per pane, and the number to ask with next. A number from before a restart of
     the bridge is higher than any here: everything is given again */
  since(after = 0) {
    this.#asked = this.clock();
    const from = after > this.#seq ? 0 : after;
    return { seq: this.#seq, panes: Object.fromEntries(Object.entries(this.#panes).map(([k, v]) => [k, v.filter(e => e.seq > from).map(e => e.text)])) };
  }
}

export const panes = new LogPanes();
setTap(panes);
