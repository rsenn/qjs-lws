/** the log events behind the three panes of the inspector, doc/INSPECT.md */
import { setTap } from './log.js';
import { cdpEntry } from './cdp-view.js';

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

  /* an entry of the cdp pane is an object (cdp-view.js) when `parts` of the event are given, else the line */
  event(category, line, parts) {
    const list = this.#panes[category] ?? this.#panes.other,
      cut = t => (t.length > CUT ? `${t.slice(0, CUT)} ... (${t.length} characters)` : t);
    let entry = cut(line.trimEnd());
    if(category == 'cdp' && parts) {
      const e = cdpEntry(line.slice(0, 12), parts);
      entry = { ...e, full: cut(e.full) };
    }
    list.push({ seq: ++this.#seq, entry });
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
    return { seq: this.#seq, panes: Object.fromEntries(Object.entries(this.#panes).map(([k, v]) => [k, v.filter(e => e.seq > from).map(e => e.entry)])) };
  }
}

export const panes = new LogPanes();
setTap(panes);
