/* a turn's text split at its markdown fences (doc/PLANNER.md, "Blocks and complete"). No imports */

const block = (type, lang, lines, closed) => ({ type, lang, text: lines.join('\n'), closed });

/* `text` -> [{ type: 'text'|'code', lang, text, closed }]; blank stretches between blocks are left out */
export function blocksOf(text) {
  const out = [];
  let lines = [],
    open = null; /* { fence, lang } while in code */

  const flush = () => {
    if(lines.join('').trim()) out.push(block('text', '', lines, true));
    lines = [];
  };

  for(const line of String(text ?? '').split('\n')) {
    if(open) {
      const end = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line)?.[1];
      if(end && end[0] == open.fence[0] && end.length >= open.fence.length) {
        out.push(block('code', open.lang, lines, true));
        lines = [];
        open = null;
      } else lines.push(line);
      continue;
    }
    const start = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})\s*([^\s`]*)/.exec(line);
    if(start) {
      flush();
      open = { fence: start[1], lang: start[2] };
    } else lines.push(line);
  }

  if(open) out.push(block('code', open.lang, lines, false));
  else flush();

  return out;
}

/* true if a reply the bridge stopped waiting for must be reported as cut: not one the client limited itself
   (`limited`: the finish reason of its `stop`/`max_tokens` cut) */
export const replyCut = (complete, limited) => complete === false && !limited;

/* a conversation item as served: its blocks and whether it is whole */
export const withBlocks = item => ({ ...item, blocks: blocksOf(item.content?.[0]?.text), complete: item.complete !== false });

/* max_tokens and stop of a request as a function: text -> { text, finish }. The first stop string ends the reply
   (finish 'stop'), max_tokens cuts at four characters a token (finish 'length') */
export function limiter(body) {
  const stops = [].concat(body.stop ?? []).filter(x => typeof x == 'string' && x);
  const max = +(body.max_completion_tokens ?? body.max_tokens);
  const maxChars = max > 0 ? max * 4 : Infinity;
  const limit = text => {
    let finish = null;
    for(const x of stops) {
      const i = text.indexOf(x);
      if(i >= 0) {
        text = text.slice(0, i);
        finish = 'stop';
      }
    }
    if(text.length > maxChars) {
      text = text.slice(0, maxChars);
      finish = 'length';
    }
    return { text, finish };
  };
  limit.hold = Math.max(0, ...stops.map(x => x.length - 1)); /* a stop string may arrive split over two polls */
  return limit;
}
