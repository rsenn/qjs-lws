/**
 * edit-check: rules that refuse a write before it happens (doc/ARCHITECTURE.md "Edit checks").
 *
 * ```js
 * repeatsChange('add a comment to every function')      // true
 * isCommentOnly('document the function')                // true
 * editRejection({ tool: 'insert_above', args, request, canForEach: true, usedForEach: false, nudged: false })
 *   // null, or { text: 'error: ...', nudge: true }
 * ```
 */

import { CHANGE_REQUEST } from './loop-control.js';

/** an `insert_above` text longer than this is refused (a guess: a function's doc block is 10 to 20 lines) */
export const MAX_INSERT_LINES = 40;

const WRITES = new Set(['insert_above', 'edit_file', 'write_file']);

/** a request that orders one change over many things */
export const repeatsChange = text => /\b(every|each|all)\b/i.test(text ?? '') && CHANGE_REQUEST.test(text ?? '');

/** a task that only adds comments or documentation */
export const isCommentOnly = task => /\b(comment|document|documentation)\b/i.test(task) && !/\b(replace|rename|change|fix|remove|delete|refactor|rewrite|update|convert)\b/i.test(task);

/** a line that is a comment or blank, in C, C++, JS, shell or Python style */
export const isCommentLine = line => /^\s*(?:$|\/\/|\/\*|\*|#)/.test(line);

/**
 * Why a write is refused, null when it may go ahead.
 *
 * @param {object} s
 * @param {string} s.tool         the tool being called
 * @param {object} s.args         its arguments
 * @param {string} [s.request]    what the user typed this turn
 * @param {boolean} s.canForEach  for_each is offered in this loop
 * @param {boolean} s.usedForEach for_each was called in this loop
 * @param {boolean} s.nudged      the for_each refusal was given already
 * @param {string} [s.item]       the item of a for_each run
 * @param {boolean} [s.commentOnly] the task only adds comments
 * @returns {{text: string, nudge: boolean}|null}
 */
export function editRejection({ tool, args = {}, request, canForEach, usedForEach, nudged, item, commentOnly }) {
  if(!WRITES.has(tool)) return null;

  if(canForEach && !usedForEach && !nudged && repeatsChange(request)) return { nudge: true, text: 'error: this request repeats over many things - list every item and call for_each once (task = the change for one item) instead of editing one by one. Nothing was changed.' };

  if(tool !== 'insert_above') return null;

  const text = String(args.text ?? '');
  const lines = text.replace(/\n$/, '').split('\n');

  if(lines.length > MAX_INSERT_LINES) return { nudge: false, text: `error: the text is ${lines.length} lines, more than ${MAX_INSERT_LINES} - insert only what the task asks for, not a copied block. Nothing was changed.` };

  if(commentOnly) {
    const bad = lines.find(l => !isCommentLine(l));
    if(bad !== undefined) return { nudge: false, text: `error: this task only adds comments, but the text has a line that is not a comment: ${bad.trim().slice(0, 80)}. Nothing was changed.` };
  }

  if(item && /^[A-Za-z_]\w*$/.test(item) && !new RegExp(`\\b${item}\\b`).test(String(args.anchor ?? ''))) return { nudge: false, text: `error: this item is ${item}, but the anchor does not contain it - anchor on the line that declares ${item}. Nothing was changed.` };

  return null;
}
