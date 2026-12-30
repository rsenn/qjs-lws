/* DELETE /v1/conversations/{id}/chat: delete the chat on its site (doc/PLANNER.md, "Delete a chat on the site") */
import { chatId } from './chat-name.js';
import { BridgeError, json, failure } from './errors.js';

export const NO_DELETE = ['qwen', 'chatgpt', 'mistral', 'deepai'];

/* BridgeError for a request that must not reach the site, else null */
export function deleteCheck(rec, confirm) {
  const id = rec.url ? chatId(rec.url) : null;
  if(!id) return new BridgeError('chat_not_found', 'the chat has no address on a site');
  if(confirm !== id) return new BridgeError('confirm_mismatch', `confirm must be the chat's id, ${id}`);
  if(NO_DELETE.includes(rec.site)) return new BridgeError('delete_unsupported', `the bridge cannot delete a chat on ${rec.site}`);
  return null;
}

/* what Chats.delete() answered when it did not */
export const deleteError = why => new BridgeError(/no designator|never deleted/.test(why) ? 'delete_refused' : /no chat ".*" in the sidebar/.test(why) ? 'chat_not_found' : 'delete_failed', why);

async function drive(bridge, rec, ref, force) {
  const unlock = await bridge.lock(rec.url);
  let chat;
  try {
    const { Chats } = await import('./chats.js');
    chat = await bridge.acquire(rec.site, [], null, rec.url);
    await chat.openChat(rec.url, ref);
    const r = await new Chats(chat.cdp, chat.site).delete(chatId(rec.url), { force });
    chat.dirty = true;
    return r;
  } finally {
    if(chat) bridge.release(chat);
    unlock();
  }
}

/* `conv` the conversation id, `ref` the designator, forget() drops the record and the cached turns */
export async function deleteRoute(bridge, url, rec, { conv, ref, forget }) {
  const answer = e => {
    const f = failure(e);
    return json(f.body, f.status);
  };
  const bad = deleteCheck(rec, url.searchParams.get('confirm'));
  if(bad) return answer(bad);
  try {
    const r = await drive(bridge, rec, ref, url.searchParams.get('force') == 'true');
    if(!r.ok) return answer(deleteError(r.why));
  } catch(e) {
    return answer(e);
  }
  forget();
  return json({ id: conv, object: 'conversation.chat.deleted', deleted: true, chat: { id: chatId(rec.url), url: rec.url } });
}
