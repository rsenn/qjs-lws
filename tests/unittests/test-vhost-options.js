/* the shapes a chain of vhost options (here extraMimetypes) can be given in */
import { tests, assertEquals } from './tinytest.js';
import { createServer, LWSMPRO_FILE } from 'lws.so';
import { fetch } from '../../lib/fetch.js';
import { freePort } from './subprocess-utils.js';
import * as os from 'os';
import * as std from 'std';

const dir = `/tmp/qjs-lws-vhost-options-${os.getpid()}`;
os.mkdir(dir);

const file = std.open(`${dir}/a.xyz`, 'w');
file.puts('hi\n');
file.close();

async function mimetype(extraMimetypes) {
  const port = freePort(),
    server = createServer({
      port,
      vhostName: 'localhost',
      mounts: [{ mountpoint: '/', origin: dir, originProtocol: LWSMPRO_FILE, extraMimetypes }],
      protocols: [{ name: 'http', callback: () => 0 }],
    });

  try {
    const response = await fetch(`http://127.0.0.1:${port}/a.xyz`);

    return response.status == 200 ? response.headers.get('content-type') : response.status;
  } finally {
    server.destroy();
  }
}

await tests({
  async 'a { name: value } map'() {
    assertEquals(await mimetype({ '.abc': 'text/abc', '.xyz': 'text/xyz' }), 'text/xyz');
  },
  async 'an array of { name, value }'() {
    assertEquals(await mimetype([{ name: '.xyz', value: 'text/xyz' }]), 'text/xyz');
  },
  async 'one tuple'() {
    assertEquals(await mimetype(['.xyz', 'text/xyz']), 'text/xyz');
  },
  async 'entries without a name are left out'() {
    assertEquals(await mimetype([{ value: 'text/no' }, {}, { name: '.xyz', value: 'text/xyz' }]), 'text/xyz');
  },
  async 'an empty array adds nothing'() {
    assertEquals(typeof (await mimetype([])), 'number');
  },
});

os.remove(`${dir}/a.xyz`);
os.remove(dir);
std.exit(0);
