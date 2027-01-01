# Inspector

A small read-only web page on the bridge's own port to see what the bridge is doing.

## Rules

- `GET /ui` is the page, `GET /inspect` one JSON snapshot of the bridge. The page asks for the snapshot every
  2 seconds; no WebSocket, no state in the server for the page.
- Tabs and chats: a tree of the tabs that are on a known site, each with the chats its sidebar shows
  (`GET /inspect/chats?target=ID`). The page reads a tab's sidebar when it first sees the tab, when the tab's
  address changes and when the node is expanded again, not on every poll. It only reads the page: a closed or
  not yet loaded sidebar gives no chats, it is not opened or scrolled.
- Read-only: nothing on the page types, closes or changes anything.
- A conversation row has a triangle that expands its history, asked once per expand from
  `GET /v1/conversations/{id}/items`, newest 100 turns first read, shown oldest first, with a button for older
  ones. This is the one thing on the page that may open or scroll a tab (and start a browser), and only on that
  click: the history is what the endpoint gives, not only the saved copy.
- The port is loopback only. Both routes also refuse a Host header other than `127.0.0.1` or `localhost`, so a
  web page that rebinds its own name to loopback cannot read chat titles and addresses. No CORS headers.
- No prompt or reply text in the snapshot (only in an expanded history), no request bodies, no cookies or authorization headers: only method, path, peer,
  user agent and session name of a request.
- The snapshot never starts a browser (it does find the bridge's own one that already runs): tabs are listed only of a browser that already runs (or is attached).
- Text from pages and clients (titles, user agents) is put into the page as text, never as markup.

## What is shown

- clients: requests in flight and the last 50 finished ones. A streaming reply is in flight until its stream
  ends. The page's own polls are not listed. lws does not list idle keep-alive connections, so a client shows
  only while and after it asks for something.
- CDP connections: every open DevTools connection, its target, age, commands sent and unanswered.
- browsers and tabs: each browser the bridge drives, its page tabs, and for a tab of the bridge its site,
  session and whether it is busy.
- conversations: the chat records of the bridge, each expandable to its history.
- tabs and chats: as above; the chat the tab has open is bold.
- sites: their state as `GET /v1/providers` gives it.

## Files

inspect.js (snapshot, routes), clients.js (the request list), inspect-page.js (the page).

## Open

- actions from the page (close a tab, restart) are not planned.
