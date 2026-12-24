/**
 * Run by host.c in a context that imported lws.so before and after other
 * contexts did: every class of the module has to recognise its own objects,
 * those C creates included, and a server has to accept a connection.
 */
import * as std from 'std';
import { LWSSockAddr46, LWSSPA, LWSVhost, X509Certificate, View, Buffer, LWSMPRO_CALLBACK, createServer } from './lws.so';

globalThis.passed = 0;

globalThis.run = (tag, port, cert) => {
  const bad = [];
  const ok = (v, what) => v || bad.push(what);
  let server;

  const done = error => {
    if(!bad.length && !error) globalThis.passed++;

    std.puts(`${tag}: ${bad.length || error ? `FAILED ${bad} ${error ?? ''}` : 'ok'}\n`);
    std.out.flush();
    server.destroy();
  };

  const b = new Buffer(new ArrayBuffer(4));

  ok(new View(new ArrayBuffer(4)) instanceof View, 'View');
  ok(b instanceof Buffer && b instanceof View, 'Buffer');
  ok(new LWSSockAddr46('127.0.0.1', 80) instanceof LWSSockAddr46, 'LWSSockAddr46');
  ok(new X509Certificate(std.loadFile(cert)) instanceof X509Certificate, 'X509Certificate');

  server = createServer({
    port,
    vhostName: 'localhost',
    mounts: [{ mountpoint: '/', protocol: 'http', originProtocol: LWSMPRO_CALLBACK }],
    protocols: [
      {
        name: 'http',
        onFilterHttpConnection(wsi) {
          try {
            const spa = new LWSSPA(wsi, { paramNames: ['a'] });
            const name = `v${port}`;
            const vhost = new LWSVhost(server, { vhostName: name, port: port + 100, protocols: [{ name: 'http', callback: () => 0 }] });

            ok(spa instanceof LWSSPA && typeof spa.process == 'function', 'LWSSPA');
            ok(vhost instanceof LWSVhost && wsi.context.getVhostByName(name) instanceof LWSVhost, 'LWSVhost');
            ok(wsi.peer instanceof LWSSockAddr46, 'wsi.peer');
            done();
          } catch(e) {
            done(`${e.message}\n${e.stack}`);
          }

          return -1;
        },
      },
    ],
  });

  server.clientConnect({ address: '127.0.0.1', port, path: '/', host: 'localhost', method: 'GET', protocol: 'http' });
};
