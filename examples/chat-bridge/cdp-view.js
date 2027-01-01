/** DevTools traffic as the lines of the inspector's CDP pane, and the folding of loops in it (doc/INSPECT.md) */

const short = (v, max = 100) => {
  const s = String(v).replace(/\s+/g, ' ');
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

/* the first CSS selector an expression looks for */
function selectorOf(code) {
  const m = /querySelector(?:All)?\(\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/.exec(code) ?? /\)\(\s*("(?:\\.|[^"\\])*")\s*\)/.exec(code);
  return m ? m[1].slice(1, -1).replace(/\\(.)/g, '$1') : null;
}

/* what a Runtime.evaluate expression does, as { kind, what } */
function evalSummary(code) {
  const sel = selectorOf(code);
  const what = short(sel ?? code.replace(/^\(\(\) => \{\s*/, ''));
  const by = /\.scrollTop = (true|false) \?.*?clientHeight \* (-?[\d.]+)/s.exec(code);
  if(by) return { kind: 'scroll', what: by[1] == 'true' ? 'to the end of the chat' : `chat by ${by[2]} screens` };
  if(/scrollIntoView|scrollTo\(|scrollBy\(|\.scrollTop\s*=[^=]/.test(code)) return { kind: 'scroll', what };
  if(/\.click\(\)|\?\.click\b/.test(code)) return { kind: 'click', what };
  if(/\.focus\(\)/.test(code)) return { kind: 'focus', what };
  return { kind: 'read', what };
}

/* a command as { kind, what } */
export function cdpSummary(method, params = {}) {
  if(method == 'Runtime.evaluate') return evalSummary(params.expression ?? '');
  if(method == 'Input.dispatchMouseEvent') {
    const at = `at ${Math.round(params.x)},${Math.round(params.y)}`;
    if(params.type == 'mouseWheel') return { kind: 'scroll', what: `wheel ${params.deltaY} ${at}` };
    return { kind: 'click', what: `${params.type} ${at}` };
  }
  if(method == 'Input.dispatchKeyEvent') return { kind: 'key', what: `${params.type} ${params.key ?? params.text ?? ''}` };
  if(method == 'Input.insertText') return { kind: 'type', what: `${params.text?.length} characters: ${short(params.text, 60)}` };
  if(method == 'Page.navigate') return { kind: 'nav', what: short(params.url) };
  const args = Object.keys(params).length ? ` ${short(JSON.stringify(params), 80)}` : '';
  return { kind: 'cdp', what: method + args };
}

/* the result of a reply in a few words */
export function cdpReply(result) {
  if(result?.exceptionDetails) return short(`exception ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
  if(result?.result?.type == 'undefined') return 'undefined';
  if(result?.result && 'value' in result.result) return short(JSON.stringify(result.result.value));
  const s = JSON.stringify(result ?? {});
  return s == '{}' ? 'ok' : short(s, 60);
}

/* a `cdp` log event as an entry of the pane: a command { time, target, id, kind, what, key, full }, or the reply to
   one { time, target, id, reply, failed, full }. `key` is equal for commands that do the same */
export function cdpEntry(time, { event, fields = {}, payload = [] }) {
  const full = payload.map(l => l.replace(/^\| /, '')).join('\n'),
    base = { time, target: fields.target, full };
  let data;
  try {
    data = JSON.parse(full || '{}');
  } catch(e) {
    data = {};
  }

  let m;
  if((m = /^#(\d+) > (.+)$/.exec(event))) {
    const key = `${fields.target} ${m[2]} ${full}`;
    return { ...base, id: +m[1], ...cdpSummary(m[2], data), key };
  }
  if((m = /^#(\d+) < (\S+)/.exec(event))) {
    const failed = m[2] != 'ok' || !!data.exceptionDetails;
    return { ...base, id: +m[1], failed, reply: m[2] == 'ok' ? cdpReply(data) : short(data.message ?? m[2]) };
  }
  if((m = /^event < (.+)$/.exec(event))) return { ...base, kind: 'event', what: m[1], key: `${fields.target} ${event}` };
  return { ...base, kind: 'cdp', what: event, key: `${fields.target} ${event}` };
}

/* folds a loop at the end of `rows` ({ key, n, rep }): a row equal to the one before counts up its `n`, a repeated
   cycle of 2 to 6 rows counts up `rep` of its first row. Returns [dropped, kept] pairs. The inspector page gets
   this function as source text: it must not use anything outside itself */
export function foldRows(rows) {
  const gone = [];
  const last = rows[rows.length - 1],
    prev = rows[rows.length - 2];
  if(prev && !prev.period && !last.period && prev.key === last.key) {
    prev.n += last.n;
    gone.push([rows.pop(), prev]);
  }
  for(let p = 2; p <= 6 && rows.length >= 2 * p; p++) {
    const tail = rows.slice(-p),
      block = rows.slice(-2 * p, -p);
    const fresh = tail.every(r => !r.period);
    const same = tail.every((r, i) => r.key === block[i].key && r.n === block[i].n);
    const one = block.every(r => !r.period) || (block[0].period === p && block[0].head && block.slice(1).every(r => r.period === p && !r.head));
    if(!fresh || !same || !one) continue;
    block.forEach((r, i) => Object.assign(r, { period: p, head: i === 0 }));
    block[0].rep++;
    rows.length -= p;
    tail.forEach((r, i) => gone.push([r, block[i]]));
    break;
  }
  return gone;
}
