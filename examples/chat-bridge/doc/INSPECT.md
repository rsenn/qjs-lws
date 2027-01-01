# Inspector

A small read-only web page on the bridge's own port to see what the bridge is doing.

## Rules

- `GET /ui` is the page, `GET /inspect` one JSON snapshot of the bridge. The page asks for the snapshot every
  2 seconds; no WebSocket, no state in the server for the page.
- Tabs and chats: a tree of the tabs that are on a known site, each with the chats its sidebar shows
  (`GET /inspect/chats?target=ID`). The page reads a tab's sidebar when it first sees the tab, when the tab's
  address changes and when the node is expanded again, not on every poll. It only reads the page: a closed or
  not yet loaded sidebar gives no chats, it is not opened or scrolled.
- Three scroll panes show the log events as they happen: CDP commands and replies (`cdp`), the traffic with the
  OpenAI clients (`http`), and everything else. The page asks `GET /inspect/log?after=N` every second. A pane
  always jumps to its end when events arrive, also when it was scrolled up.
- The CDP pane is for reading, not for the protocol: one line per command with time, site of the tab, what it does
  (`scroll`, `click`, `type`, `key`, `nav`, `read`) and, once it arrives, its reply. A click on a line shows the
  parameters and the reply. Scrolls are marked in colour.
- Loops show as a count, not as more lines: a command, or a cycle of up to 6 commands, that repeats with the same
  parameters stays once, with the number of rounds and the latest time and reply.
- The panes hold bodies, prompts included: that is their purpose, and the Host check below covers them. The
  bridge keeps the last 500 events of each pane in memory, an event cut after 4000 characters (`bridge.log` stays
  uncut).
- CDP traffic is captured while a page asked in the last 5 seconds, also without `--verbose`, and never goes to
  the log file without it. So the CDP pane starts empty when the page is opened.
- The inspector's own requests are not logged.
- Read-only: nothing on the page types, closes or changes anything.
- A conversation row has a triangle that expands its history, asked once per expand from
  `GET /v1/conversations/{id}/items`, newest 100 turns first read, shown oldest first, with a button for older
  ones. This is the one thing on the page that may open or scroll a tab (and start a browser), and only on that
  click: the history is what the endpoint gives, not only the saved copy.
- The port is loopback only. Both routes also refuse a Host header other than `127.0.0.1` or `localhost`, so a
  web page that rebinds its own name to loopback cannot read chat titles and addresses. No CORS headers.
- No prompt or reply text in the snapshot (only in an expanded history and the panes), no request bodies, no cookies or authorization headers: only method, path, peer,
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

inspect-log.js (the events of the panes), cdp-view.js (a command as a line, the folding of loops), inspect.js (snapshot, routes), clients.js (the request list), inspect-page.js (the page).

## Open

- actions from the page (close a tab, restart) are not planned.
