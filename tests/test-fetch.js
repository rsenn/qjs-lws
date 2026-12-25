/**
 * Exercises fetch() across all 4 combinations of {HTTP/1.1, H2} x {plain,
 * TLS}, each against its own fixture server - one crawl per combination,
 * one server lifecycle per combination (started, used, destroyed, in
 * sequence - never more than one live at a time). TLS combinations use a
 * freshly generated self-signed certificate (lib/lws/tls.js) for both
 * sides: the server presents it, the client trusts that exact cert via
 * `tls.ca` rather than disabling verification - no dependency on
 * checked-in cert files or the system CA bundle.
 *
 * Each combination crawls its own tiny fixture site (LWSMPRO_FILE mount)
 * with a same-host link-following crawler - deterministic, no network
 * access required - and asserts the whole site was actually reached.
 */
import { fetch } from '../lib/fetch.js';
import createContext from '../lib/lws/context.js';
import { generateSelfSignedCert } from '../lib/lws/tls.js';
import { http } from '../lib/lws/protocols.js';
import { MultipartFormData, File } from '../lib/lws/multipart.js';
import { ReadableStream } from '../lib/lws/streams.js';
import { URL } from '../lib/lws/url.js';
import { tests, assert } from './unittests/tinytest.js';
import { toString, toArrayBuffer, logLevel, LWSMPRO_FILE, LWSMPRO_CALLBACK, LLL_USER, LWS_SERVER_OPTION_H2_PRIOR_KNOWLEDGE } from 'lws.so';
import { mkdir } from 'os';
import * as std from 'std';

logLevel(LLL_USER);

/* Resolves `link` against `base`, rejecting anything but http(s). */
function resolveUrl(link, base) {
  const u = new URL(link, base);
  if(u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`unsupported scheme: ${u.protocol}`);
  return u.href;
}

function originOf(url) {
  return new URL(url).origin;
}

const ROOT = '/tmp/test-fetch-fixture';

const FIXTURE = {
  'index.html': `<html><body>
    <a href="/page2.html">page2</a>
    <a href="/page3.html">page3 (absolute, same host)</a>
    <a href="https://example.com/">external</a>
    <img src="/img/logo.png">
    <script src="/js/app.js"></script>
    <link rel="stylesheet" href="/css/style.css">
    <style>body { background: url(/img/bg.png); }</style>
  </body></html>`,
  'page2.html': `<html><body><a href="/index.html">back to index</a></body></html>`,
  'page3.html': `<html><body>leaf page, no further links</body></html>`,
  'img/logo.png': 'not a real png, just bytes',
  'img/bg.png': 'not a real png either',
  'js/app.js': 'console.log("fixture script");',
  'css/style.css': 'body { color: red; }',
};

function writeFixture() {
  mkdir(ROOT);
  mkdir(`${ROOT}/img`);
  mkdir(`${ROOT}/js`);
  mkdir(`${ROOT}/css`);

  for(const [name, content] of Object.entries(FIXTURE)) {
    const f = std.open(`${ROOT}/${name}`, 'w+');
    f.puts(content);
    f.close();
  }
}

/**
 * Starts a single fixture server for one combination; caller destroy()s it
 * when done. `h2c`, only meaningful without `tls`, opts the vhost into
 * accepting an h2 client preface directly over plain TCP
 * (LWS_SERVER_OPTION_H2_PRIOR_KNOWLEDGE) - without it, a prior-knowledge h2
 * connection attempt just gets dropped, since ALPN (TLS's usual way of
 * negotiating h2) doesn't exist to negotiate it over plain TCP.
 */
function serveFixture(port, tls, h2c) {
  return createContext({
    port,
    vhostName: 'localhost',
    ...(tls ? { tls } : {}),
    ...(h2c ? { options: LWS_SERVER_OPTION_H2_PRIOR_KNOWLEDGE } : {}),
    mounts: [{ mountpoint: '/', origin: ROOT, def: 'index.html', originProtocol: LWSMPRO_FILE }],
    protocols: [{ name: 'http' }],
  });
}

const LINK_RE = /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi;
const IMG_RE = /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;
const SCRIPT_RE = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;
const STYLESHEET_RE = /<link\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi;
const CSS_URL_RE = /url\(\s*["']?([^"')]+)["']?\s*\)/gi;
const ABSOLUTE_URL_RE = /https?:\/\/[^\s"'<>()]+/gi;

function extractUrls(html) {
  const found = new Set();

  for(const re of [LINK_RE, IMG_RE, SCRIPT_RE, STYLESHEET_RE, CSS_URL_RE]) {
    re.lastIndex = 0;
    let m;
    while((m = re.exec(html))) found.add(m[1]);
  }

  ABSOLUTE_URL_RE.lastIndex = 0;
  let m;
  while((m = ABSOLUTE_URL_RE.exec(html))) found.add(m[0]);

  return found;
}

/** Crawls `startUrl` same-host, fetching every page/asset it can reach. Returns a summary for the caller to assert on. */
async function crawl(startUrl, fetchOptions) {
  const startOrigin = originOf(startUrl);
  const visited = new Set();
  const queue = [startUrl];
  const foreign = new Set();
  const connections = []; // { url, fd, h2, tls } for every fetch, in order

  while(queue.length) {
    const url = queue.shift();
    if(visited.has(url)) continue;
    visited.add(url);

    const resp = await fetch(url, {
      ...fetchOptions,
      pwsi(wsi) {
        connections.push({ url, fd: wsi.network?.fd, h2: wsi.h2, tls: !!wsi.tls });
      },
    });

    assert(resp.status === 200, `${url} -> status ${resp.status}`);

    const contentType = resp.headers.get('content-type') ?? '';
    const isText = /html|css|javascript|text/.test(contentType);

    let body = '';
    if(isText) for await(const chunk of resp.body) body += toString(chunk.buffer);
    else for await(const chunk of resp.body); // drain non-text bodies

    console.log(`  fetched ${url} -> ${resp.status} (${contentType || 'unknown type'}, ${body.length} bytes)`);

    if(!isText) continue;

    for(const link of extractUrls(body)) {
      let abs;
      try {
        abs = resolveUrl(link, url);
      } catch(e) {
        continue; // not a URL we can resolve (e.g. "javascript:...")
      }

      const linkOrigin = originOf(abs);

      if(linkOrigin !== startOrigin) {
        foreign.add(abs);
        continue;
      }

      if(!visited.has(abs) && !queue.includes(abs)) queue.push(abs);
    }
  }

  return { visited, foreign, connections };
}

/** Runs one {h2, tls} combination against its own, freshly started fixture server. */
async function runCombo(label, port, { h2, tls }) {
  console.log(`\n=== ${label} (port ${port}) ===`);

  const ctx = serveFixture(port, tls?.server, h2 && !tls);

  try {
    const scheme = tls ? 'https' : 'http';
    const startUrl = `${scheme}://127.0.0.1:${port}/index.html`;

    const { visited, foreign, connections } = await crawl(startUrl, { keepAlive: true, h2, tls: tls?.client });

    assert(visited.size === 7, `expected 7 same-host pages/assets, got ${visited.size}: ${[...visited]}`);
    assert(foreign.size === 1, `expected 1 foreign link, got ${foreign.size}: ${[...foreign]}`);

    for(const c of connections) {
      assert(c.tls === !!tls, `${c.url}: expected wsi.tls ${!!tls}, got ${c.tls}`);
      console.log(`  ${c.url} -> fd ${c.fd}, h2=${c.h2}, tls=${c.tls}`);
    }

    console.log(`${label}: OK (${connections.length} fetches, ${new Set(connections.map(c => c.fd)).size} distinct connection(s))`);
  } finally {
    ctx.destroy();
  }
}

/**
 * A multipart/form-data POST, end to end: `MultipartFormData` (lib/lws/
 * multipart.js) encodes a text field and a `File` field as a request body -
 * `Request` (lib/lws/request.js) picks up its `.contentType` on its own, so
 * the `fetch()` call below never sets `Content-Type` by hand - and the
 * server decodes it back via `req.formData()` (`ServerRequest`,
 * lib/lws/request.js, gets that from `MultipartMixin` - lib/lws/
 * multipart.js - which `HttpProtocol`, lib/lws/protocols.js, drives
 * automatically for any multipart/form-data request).
 */
async function testMultipartPost() {
  console.log('\n=== multipart POST (file + form field) ===');

  const port = 8923;
  let received;

  const ctx = createContext({
    port,
    vhostName: 'localhost',
    mounts: [{ mountpoint: '/', protocol: 'http', originProtocol: LWSMPRO_CALLBACK }],
    protocols: [
      {
        name: 'http',
        ...http(async (req, resp) => {
          received = await req.formData();
          resp.status(200).end('ok');
        }),
      },
    ],
  });

  try {
    const fileContent = 'line one\nline two\nline three\n'.repeat(20);
    let controller;
    const fileStream = new ReadableStream({ start: c => (controller = c) });
    controller.enqueue(toArrayBuffer(fileContent));
    controller.close();

    const file = new File(fileStream, 'notes.txt', { type: 'text/plain' });
    const body = new MultipartFormData({ username: 'alice', bio: 'hello world', notes: file });

    const resp = await fetch(`http://127.0.0.1:${port}/upload`, { method: 'POST', body, keepAlive: false });

    assert(resp.status === 200, `expected 200, got ${resp.status}`);
    assert((await resp.text()) === 'ok', "expected the server's ack body");

    assert(received.username === 'alice', `expected username "alice", got ${JSON.stringify(received.username)}`);
    assert(received.bio === 'hello world', `expected bio "hello world", got ${JSON.stringify(received.bio)}`);
    assert(typeof received.notes?.text === 'function', 'expected notes to be a File (with a .text() method)');
    assert(received.notes.name === 'notes.txt', `expected file name "notes.txt", got ${JSON.stringify(received.notes.name)}`);

    const receivedText = await received.notes.text();
    assert(receivedText === fileContent, `expected the file content to survive the round trip byte for byte (got ${receivedText.length} of ${fileContent.length} bytes)`);

    console.log(`multipart POST: OK (username=${received.username}, bio=${received.bio}, file=${received.notes.name} ${receivedText.length} bytes)`);
  } finally {
    ctx.destroy();
  }
}

writeFixture();

// Generated once, reused for both TLS combinations below - the server
// presents it, the client trusts that exact cert as its CA (a
// self-signed cert verifies fine against itself as a degenerate,
// one-node trust chain) rather than disabling verification.
const { cert, key } = generateSelfSignedCert({ commonName: '127.0.0.1' }); // one name only, the address connected to
const tls = { server: { cert, key }, client: { ca: cert } };

await tests({
  'HTTP/1.1, plain'() {
    return runCombo('HTTP/1.1, plain', 8919, { h2: false, tls: null });
  },

  'HTTP/1.1, TLS'() {
    return runCombo('HTTP/1.1, TLS', 8920, { h2: false, tls });
  },

  'H2, plain'() {
    return runCombo('H2, plain', 8921, { h2: true, tls: null });
  },

  'H2, TLS'() {
    return runCombo('H2, TLS', 8922, { h2: true, tls });
  },

  'multipart POST (file + form field)': testMultipartPost,
});

// fetch() keeps a lazily-created LWSContext singleton alive for the life
// of the process (shared across calls by design) - nothing above ever
// destroys it, so the event loop would otherwise never drain on its own.
std.exit(0);
