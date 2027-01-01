/**
 * draft: takes a person's unsent text out of the prompt box for a send and puts it back. See doc/DESIGN.md,
 * "Text a person left in the prompt box".
 */
import fs from 'fs';
import process from 'process';
import { setTimeout } from 'os';
import { log } from './log.js';
import { inputBusy } from './errors.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const DIR = () => `${process.env.XDG_CACHE_HOME || `${process.env.HOME}/.cache`}/chat-bridge/drafts`;

/* page-side function: what a prompt box holds, line breaks as typed. innerText doubles them between the paragraphs
   of rich editors, and a <br> that ends a block only keeps it open. Runs in the page too: no outside names */
export function boxText(box) {
  if(typeof box.value == 'string') return box.value;
  const walk = node => {
    let out = '', block = false, first = true;
    for(const c of node.childNodes) {
      if(c.nodeType == 3) {
        if(!c.data) continue;
      } else if(c.nodeType != 1) continue;
      const own = /^(P|DIV|LI|UL|OL|PRE|BLOCKQUOTE|H[1-6])$/.test(c.nodeName);
      if(!first && (own || block)) out += '\n';
      out += c.nodeType == 3 ? c.data : c.nodeName == 'BR' ? (c.nextSibling ? '\n' : '') : walk(c);
      block = own;
      first = false;
    }
    return out;
  };
  return walk(box);
}

const find = chat => `[...document.querySelectorAll(${JSON.stringify(chat.site.input)})].find(e => e.offsetParent)`;

const read = chat => chat.cdp.eval(`(() => { const e = ${find(chat)}; return e ? (${boxText})(e) : ''; })()`);

/* a file of its own, so the text is not lost whatever happens to the tab or the bridge */
function save(text) {
  const dir = DIR();
  const file = `${dir}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`;
  for(const d of [dir.replace(/\/chat-bridge\/drafts$/, ''), dir.replace(/\/drafts$/, ''), dir])
    try {
      fs.mkdirSync(d, 0o700);
    } catch(e) {}
  const { O_WRONLY, O_CREAT, O_EXCL } = fs.constants;
  const fd = fs.openSync(file, O_WRONLY | O_CREAT | O_EXCL, 0o600);
  fs.writeSync(fd, text);
  fs.closeSync(fd);
  return file;
}

/* empties the box of `chat` and keeps its text in chat.draft = { text, file }. Throws input_busy while someone is
   typing, with upload cards in the box (they would go with the prompt), or if the box does not empty */
export async function takeDraft(chat, { still = 500, store = save } = {}) {
  const text = await read(chat);
  await sleep(still);
  if((await read(chat)) != text) throw inputBusy();
  if(chat.site.attached && (await chat.cards())) throw inputBusy();
  /* a second draft while the first is still out: both go back */
  const all = chat.draft ? `${chat.draft.text}\n${text}` : text;
  const file = store(all);
  await chat.clearInput();
  if(!(await chat.inputEmpty())) throw inputBusy();
  chat.draft = { text: all, file };
  log('send', 'draft_set_aside', { target: chat.targetId, chars: all.length, file });
}

/* types chat.draft back once the box is empty. Never over other text, never throws: if it cannot, the file stays
   and the log names it */
export async function putBack(chat, { tries = 10, wait = 300, remove = fs.unlinkSync } = {}) {
  const { draft } = chat;
  if(!draft) return;
  chat.draft = null;
  let why = 'the box holds other text';
  try {
    for(let i = 0; i < tries; i++, await sleep(wait)) {
      if(!(await chat.inputEmpty())) continue;
      await chat.cdp.eval(`${find(chat)}?.focus()`);
      await chat.cdp.send('Input.insertText', { text: draft.text });
      if((await read(chat)).trimEnd() != draft.text.trimEnd()) {
        why = 'the box does not show it as it was';
        break;
      }
      remove(draft.file);
      return log('send', 'draft_put_back', { target: chat.targetId, chars: draft.text.length });
    }
  } catch(e) {
    why = e.message;
  }
  log('send', 'draft_kept', { target: chat.targetId, file: draft.file, why });
}
