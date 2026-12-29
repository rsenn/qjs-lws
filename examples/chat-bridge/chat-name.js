/**
 * chat-name: the designator a chat gets in the site's sidebar, so the bridge and its clients can find the chat again.
 * No imports of its own (installed next to chat-bridge.js, like history.js). See doc/DESIGN.md, "Naming the chats".
 */

/** the chat id of a chat page URL: its ?chatID=, # part or last path segment, null for a site's home or a short segment */
export function chatId(href) {
  try {
    const u = new URL(href);
    /* duck keeps it in ?chatID=, deepai behind the # */
    const seg = /[?&]chatID=([^&#]+)/.exec(u.search)?.[1] ?? (u.hash.slice(1) || u.pathname.split('/').filter(Boolean).pop());
    return seg && seg.length >= 6 ? seg : null;
  } catch(e) {
    return null;
  }
}

/** which login of the site a page is on: the N of /u/N/, 0 without one */
export const accountOf = href => +(/^https?:\/\/[^/]+\/u\/(\d+)(\/|$)/.exec(String(href ?? ''))?.[1] ?? 0);

/** `home` as the login `account` sees it: inAccount('https://a.com/app', 1) is https://a.com/u/1/app */
export const inAccount = (home, account) => (account ? home.replace(/^(https?:\/\/[^/]+)(\/u\/\d+(?=\/|$))?/, `$1/u/${account}`) : home);

/** a new designator, `cb-` and six hex digits: cb-a3f9d2 */
export const newId = (rand = Math.random) => `cb-${Array.from({ length: 6 }, () => Math.floor(rand() * 16).toString(16)).join('')}`;

/** the title of a chat: the session's name alone, the designator for a chat without one */
export const titleFor = (id, session = null) => String(session ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || id;

/** the designator inside a title or a sidebar text, null if there is none */
export const idIn = text => /\bcb-[0-9a-f]{6}\b/.exec(String(text ?? ''))?.[0] ?? null;
