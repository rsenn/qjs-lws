/**
 * loop-control: the two rules that decide when the tool loop must not go on (doc/ARCHITECTURE.md "Loop control").
 *
 * ```js
 * isQuestion('Why does X fail? Fix it.')       // false, one sentence is an order
 * shouldNudge({ request, reply, ... })         // send the model back to work?
 * const p = createProgress({ limit: 4 });
 * p.result(output, { write: false });          // once per tool result of a round
 * p.endRound();                                // stale: no write, under 20% new lines
 * p.stalled();                                 // limit stale rounds in a row
 * shouldRetryItem({ stopped, wrote, messages }) // run a for_each item again?
 * stopLine({ repeatRounds, ... })              // why the harness ends the loop, '' if it does not
 * const c = createCoverage();                   // read_file ranges already seen
 * c.add({ path: 'a.c' }, output);               // a whole file was read
 * c.covers({ path: 'a.c', start: 5, end: 9 }); // true: lines 5-9 are inside it
 * ```
 */

/** the verbs of a request to modify code or files */
export const CHANGE_REQUEST = /\b(add|insert|change|fix|refactor|rename|remove|delete|write|create|update|implement|replace|document|comment|convert|rewrite)\b/i;

/** phrases that mark a report-only task: no code changes wanted */
export const REPORT_ONLY = /\b(do not|don't|do NOT)\s+(make|do|perform)\s+(any\s+)?(code\s+)?changes?\b|\b(just|only)\s+(read|investigate|analyze|inspect|examine|look)\b|\breport\s+(your\s+)?findings?\b|\binvestigation\s+only\b|\bno\s+(code\s+)?changes?\b|\b(read|analysis|inspection)\s+only\b/i;

const POLITE_ORDER = /^(please\b|(can|could|would|will)\s+you\b)/i;
const ASKS = /^(how|why|what|which|where|when|who|whose|is|are|does|do|did|should)\b/i;

/** a sentence that asks and does not order: `can you add x?` is an order */
const sentenceAsks = s => !POLITE_ORDER.test(s) && (/\?$/.test(s) || ASKS.test(s));

/**
 * True when every sentence of the request is a question.
 *
 * @param {string} text what was typed
 */
export function isQuestion(text) {
  const sentences = String(text ?? '')
    .split(/(?<=[.?!])\s+|\n+/)
    .map(s => s.trim())
    .filter(Boolean);

  return sentences.length > 0 && sentences.every(sentenceAsks);
}

/** true if the request orders a change of files: the verbs, no report-only phrase, not a question */
export const wantsChange = text => CHANGE_REQUEST.test(text) && !REPORT_ONLY.test(text) && !isQuestion(text);

/**
 * Whether a reply without tool calls is sent back to work.
 *
 * @param {object} s
 * @param {string} s.request   the last thing the user typed
 * @param {string} s.reply     the reply that has no tool calls
 * @param {number} s.nudges    nudges sent so far this turn
 * @param {number} s.max       the limit of nudges
 * @param {boolean} s.wrote    a file was written during this loop
 * @param {boolean} s.final    this was the tools-withdrawn round
 * @param {string} s.mode      the harness mode, plan never nudges
 */
export const shouldNudge = ({ request, reply, nudges, max, wrote, final, mode }) => !final && mode !== 'plan' && nudges < max && !wrote && wantsChange(request) && !/\?\s*$/.test(String(reply ?? ''));

/** true if a tool result of the conversation is an error, a declined call is the user's choice and is not */
export const hadToolError = messages => messages.some(m => m.role === 'tool' && /^error/.test(String(m.content ?? '')));

/**
 * Whether a for_each item that wrote nothing is run once more in a fresh conversation: only after a tool error,
 * a run without one was a complete answer or a refusal and would be repeated as it was.
 *
 * @param {object} s
 * @param {boolean} s.stopped   the user stopped the batch
 * @param {boolean} s.wrote     the item changed a file
 * @param {object[]} s.messages the conversation of the item
 */
export const shouldRetryItem = ({ stopped, wrote, messages }) => !stopped && !wrote && wantsChange(messages.filter(m => m.role === 'user').at(-1)?.content ?? '') && hadToolError(messages);

/**
 * The one line that says why the harness ends the loop with a withdrawn-tools round, empty if it does not.
 *
 * @param {object} s
 * @param {number} s.round        0-based number of the coming round
 * @param {number} s.maxRounds
 * @param {number} s.repeatRounds rounds in a row made only of repeated calls
 * @param {number} s.maxRepeat    the limit of those
 * @param {number} s.staleRounds  rounds in a row without news
 * @param {boolean} s.stalled     the stale limit is reached
 */
export function stopLine({ round, maxRounds, repeatRounds, maxRepeat, staleRounds, stalled }) {
  const roundLimit = round >= maxRounds - 1;
  const why = repeatRounds >= maxRepeat ? `the same calls repeated for ${repeatRounds} rounds` : stalled ? `no new information for ${staleRounds} rounds` : roundLimit ? `round limit (${maxRounds}) reached` : '';

  return why && `stopped: ${why} - tools withdrawn, the model answers from what it has; say "continue" to go on${repeatRounds < maxRepeat && !stalled ? ', or raise --max-rounds' : ''}`;
}

const NOT_FILE = /^(error|\(declined|\(not found|\(cannot read|\(.+ is not a regular file)/;

/** the lines a read_file result holds: { a, b, total } (total is undefined for a truncated read), null if it is no file text */
function spanOf(args, output) {
  const text = String(output ?? '');
  const head = /^\(lines (\d+)-(\d+) of (\d+)\)\n/.exec(text);

  if(head) return { a: +head[1], b: +head[2], total: +head[3] };
  if(args.start || args.end || NOT_FILE.test(text)) return null;

  const cut = text.lastIndexOf('\n... (truncated at ');

  if(cut >= 0) return { a: 1, b: text.slice(0, cut).split('\n').length - 1 };

  const total = text.split('\n').length;

  return { a: 1, b: total, total };
}

/**
 * Remembers which lines of which files the model has read, to tell a read that only repeats lines it has.
 * Forget everything when a file or the world may have changed.
 */
export function createCoverage() {
  const spans = new Map();
  const key = path => String(path ?? '').replace(/^\.\//, '');

  return {
    /** records the result of a read_file call */
    add(args, output) {
      const span = spanOf(args ?? {}, output);

      if(span) spans.set(key(args.path), [...(spans.get(key(args.path)) ?? []), span]);
    },

    /** true if `args` ask for a range that lies inside one earlier read of the same path */
    covers(args) {
      if(!args?.start && !args?.end) return false;

      const s = Math.max(1, +args.start || 1);

      return (spans.get(key(args.path)) ?? []).some(({ a, b, total }) => {
        const e = Math.min(+args.end || total || Infinity, total ?? Infinity);

        return e !== Infinity && s >= a && e <= b;
      });
    },

    clear: () => spans.clear(),
  };
}

/** the non-blank trimmed lines of a tool result, `(empty)` for none */
const linesOf = output => {
  const lines = String(output ?? '')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);

  return lines.length ? lines : ['(empty)'];
};

/**
 * Counts rounds that brought nothing new.
 *
 * @param {object} [o]
 * @param {number} [o.limit]    stale rounds in a row that stop the loop, 0 = never
 * @param {number} [o.minNew]   share of new lines under which a round is stale
 */
export function createProgress({ limit = 4, minNew = 0.2 } = {}) {
  const seen = new Set();
  let total = 0;
  let fresh = 0;
  let wrote = false;
  let stale = 0;

  return {
    /**
     * One tool result of the running round.
     *
     * @param {string} output
     * @param {{write?: boolean, repeat?: boolean}} [how]  write: a file was changed, repeat: the call was a repeat
     */
    result(output, { write = false, repeat = false } = {}) {
      if(write) wrote = true;

      for(const line of linesOf(output)) {
        total++;

        if(!seen.has(line)) {
          seen.add(line);
          if(!repeat) fresh++;
        }
      }
    },

    /** closes the round, true if it was stale */
    endRound() {
      const isStale = !wrote && total > 0 && fresh / total < minNew;

      stale = wrote || !isStale ? 0 : stale + 1;
      total = fresh = 0;
      wrote = false;

      return isStale;
    },

    /** the loop has had `limit` stale rounds in a row */
    stalled: () => limit > 0 && stale >= limit,

    /** stale rounds in a row so far */
    get staleRounds() {
      return stale;
    },
  };
}
