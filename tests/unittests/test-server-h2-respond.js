/**
 * A native protocol answering over HTTP/2: the body after respond() arrives,
 * however it is written, and a response without one ends. curl is the client.
 * See doc/native/http-server.md.
 */
import { exit } from 'std';
import * as os from 'os';
import { LWS_SERVER_OPTION_DO_SSL_GLOBAL_INIT, LWS_WRITE_HTTP_FINAL, LWSMPRO_CALLBACK } from 'lws.so';
import { tests, eq } from './tinytest.js';
import { createContext } from '../../lib/lws/context.js';
import { generateSelfSignedCert } from '../../lib/lws/tls.js';

const PORT = 30775;
const text = { 'content-type': 'text/plain' };

/* one way of answering per path */
const answers = {
  write(wsi) {
    wsi.respond(200, text);
    wsi.write('body', LWS_WRITE_HTTP_FINAL);
  },
  writeable(wsi) {
    wsi.respond(200, 4, text);
    wsi.wantWrite();
  },
  callback(wsi) {
    wsi.respond(200, text);
    wsi.wantWrite(() => {
      wsi.write('body', LWS_WRITE_HTTP_FINAL);
    });
  },
  headers(wsi) {
    wsi.respond(401, text);
  },
  refused(wsi) {
    wsi.respond(403, text);
    return 1;
  },
  none(wsi) {
    wsi.respond(204);
  },
};

const ctx = createContext({
  port: PORT,
  vhostName: 'localhost',
  tls: generateSelfSignedCert({ commonName: '127.0.0.1' }),
  options: LWS_SERVER_OPTION_DO_SSL_GLOBAL_INIT,
  mounts: [{ mountpoint: '/', protocol: 'http', originProtocol: LWSMPRO_CALLBACK }],
  protocols: [
    {
      name: 'http',
      onHttp(wsi) {
        return answers[wsi.uri.slice(1)](wsi);
      },
      onHttpWriteable(wsi) {
        wsi.write('body', LWS_WRITE_HTTP_FINAL);
      },
    },
  ],
});

/* the output of curl, without blocking the event loop */
async function curl(path) {
  const [outr, outw] = os.pipe();
  const pid = os.exec(['curl', '-sk', '--http2', '-m5', '-w', ' %{http_code} %{http_version} %{exitcode}', `https://127.0.0.1:${PORT}/${path}`], { block: false, stdout: outw });
  const buf = new ArrayBuffer(4096);
  let got = '',
    open = true;

  os.close(outw);
  os.setReadHandler(outr, () => {
    const n = os.read(outr, buf, 0, buf.byteLength);

    if(n > 0) got += String.fromCharCode(...new Uint8Array(buf, 0, n));
    else os.setReadHandler(outr, (open = null));
  });

  while(open !== null) await new Promise(r => os.setTimeout(r, 20));
  os.waitpid(pid, 0);
  os.close(outr);
  return got;
}

await tests({
  async 'the body follows by write()'() {
    eq(await curl('write'), 'body 200 2 0');
  },
  async 'the body follows from onHttpWriteable'() {
    eq(await curl('writeable'), 'body 200 2 0');
  },
  async 'the body follows from a wantWrite() callback'() {
    eq(await curl('callback'), 'body 200 2 0');
  },
  async 'headers alone end the response'() {
    eq(await curl('headers'), ' 401 2 0');
    eq(await curl('none'), ' 204 2 0');
  },
  async 'headers alone, then the handler closes'() {
    eq(await curl('refused'), ' 403 2 0');
  },
});

ctx.destroy();
exit(0);
