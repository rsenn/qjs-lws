# examples/ index (read this first; paths relative to examples/)
Run a script as `qjsm FILE [args]`. Each subdirectory is one application; its entry point is named below.

Task -> example:
- HTTP fetch from the command line: search.js
- forward proxy (HTTP CONNECT, SOCKS4/5, TLS): proxy/server.js
- UDP, DNS: dns-client.js (small), dns-server/server.js (recursive resolver)
- raw TCP fallback on an HTTP port: raw-proxy-fallback/server.js
- WebSocket server with a web page: websocket-chat/server.js
- TCP to WebSocket bridge: debugger/server.js
- crawling and HTML to Markdown: crawler/crawl.js
- Chrome DevTools Protocol client: inspector.js
- chatbot web pages as an OpenAI-compatible API: chat-bridge/chat-bridge.js

Single files:
search.js - web search through SerpApi; installed as bin/search
dns-client.js - A record lookup with UDPSocketStream
inspector.js - CDP inspector, single steps through scripts
try-google.js - experiment: run out.html's scripts against a minimal DOM shim
out.html - saved Google result page, input of try-google.js

Directories:
chat-bridge/ - drives chat web pages over CDP; installed as bin/chat-bridge; read chat-bridge/INDEX.md
crawler/ - crawl.js CLI, crawler/lib/crawler.js (async iterator), crawler/lib/html2md.js; README.md
debugger/ - server.js bridge, target.js sample, demo.html + demo.js browser UI
dns-server/ - server.js, resolver.js, dns-message.js (codec), cache.js, root-hints.js, bytes.js; README.md
proxy/ - server.js, lib/ (config, listeners, onward, SOCKS codec); README.md, PLAN.md
raw-proxy-fallback/ - server.js, mount-origin/ (static files)
websocket-chat/ - server.js, public/index.html

The ollama-repl harness lives in its own repository.
