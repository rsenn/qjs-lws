/* Like fake-site-server.js, but serves test/fake-site.html for every path (a chat has an address of its own, /c/ID). Usage: qjsm fake-site-server.js PORT DIR */
import { serve, Response } from '../../../lib/serve.js';
import { loadFile } from 'std';

const [port, dir] = [+scriptArgs[1], scriptArgs[2]];
const page = loadFile(`${dir}/fake-site.html`);

serve({
  hostname: '0.0.0.0',
  port,
  async fetch(req) {
    return new Response(page, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  },
});

console.log(`fake-site: http://localhost:${port}/`);
