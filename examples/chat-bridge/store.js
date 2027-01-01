/** where the bridge keeps its files, and the records of its chats in chats.json */

import { getenv, loadFile, open as fopen } from 'std';
import { mkdir, rename } from 'os';
import { chatId, newId } from './chat-name.js';

/* chats the bridge created, so they can be listed and cleaned up later:
   ~/.cache/chat-bridge/chats.json, [{ site, url, created, id (cb-xxxxxx), session, title, renamed, tries, why,
   conv (only if made by POST /v1/conversations), metadata, model, and of the last turn of a named chat:
   turn, prev, before, count, reply, given, delivered }] */
export const CHATS_DIR = `${getenv('HOME') ?? '.'}/.cache/chat-bridge`;
export const CHATS_FILE = `${CHATS_DIR}/chats.json`;
export const SERVE_FILE = `${CHATS_DIR}/serve.json`;
export const TABS_DIR = `${CHATS_DIR}/tabs`;

/* a file's content is replaced at once, never half written */
export function replaceFile(path, text) {
  mkdir(`${getenv('HOME') ?? '.'}/.cache`, 0o755);
  mkdir(CHATS_DIR, 0o755);
  mkdir(`${CHATS_DIR}/items`, 0o700);
  mkdir(`${CHATS_DIR}/watch`, 0o700);
  const f = fopen(`${path}.tmp`, 'w');
  if(!f) throw new Error(`cannot write ${path}`);
  f.puts(text);
  f.close();
  if(rename(`${path}.tmp`, path)) throw new Error(`cannot write ${path}`);
}

/* 16 hex digits of a string (two FNV-1a passes): the ids of a record that was saved without any */
export function hash(text) {
  const pass = h => {
    for(let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
    return h.toString(16).padStart(8, '0');
  };
  return pass(0x811c9dc5) + pass(0x050c5d1f);
}

export function loadChats() {
  try {
    return JSON.parse(loadFile(CHATS_FILE) ?? '[]');
  } catch(e) {
    return [];
  }
}

export const saveChats = list => replaceFile(CHATS_FILE, JSON.stringify(list, null, 1));

/* the ids of a record: its designator and its conversation id, derived from the URL where none is stored */
export const recordId = r => r.id ?? `cb-${hash(r.url ?? '').slice(0, 6)}`;

export const convId = r => r.conv ?? `conv_${hash(r.url ?? '')}`;

/* one chat has several addresses (kimi adds a query): it is told by its site and id */
export const chatKey = (name, url) => `${name} ${(url && chatId(url)) ?? url}`;

export const sameChat = (name, url) => c => c.url && chatKey(c.site, c.url) == chatKey(name, url);

/* merges `patch` into the record that `match` finds, or adds one. No await in here, so writers cannot interleave */
export function upsert(match, patch, fresh = {}) {
  const list = loadChats();
  let rec = list.find(match);
  if(!rec) list.push((rec = { created: new Date().toISOString(), id: newId(), ...fresh }));
  if(rec.url) rec.conv ??= convId(rec); /* kept when the address changes */
  Object.assign(rec, patch);
  if(rec.url) rec.conv ??= convId(rec);
  saveChats(list);
  return rec;
}
