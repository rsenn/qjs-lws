/* Like fake-site-server.js, but serves test/fake-site.html for every path (a chat has an address of its own, /c/ID). It also takes the
   control calls of doc/PLANNER.md section 6: POST /control, GET /log, and /send and /events from the page.
   Usage: qjsm fake-chats-server.js PORT DIR [CLOCKFILE] */
import { serve, Response } from '../../../lib/serve.js';
import { URL } from '../../../lib/lws/url.js';
import { loadFile, open } from 'std';
import { remove } from 'os';

const [port, dir, clockFile] = [+scriptArgs[1], scriptArgs[2], scriptArgs[3]];
/* marked, so the page asks this server what to do; served as a plain file it decides by itself */
const page = loadFile(`${dir}/fake-site.html`).replace('<script>', '<script>window.controlled = true;</script>\n<script>');

const state = { replies: [], limits: {}, notice: null, clock: null };
const log = [],
  events = [];

const now = () => state.clock ?? Math.floor(Date.now() / 1000);

function control(c) {
  for(const k of ['replies', 'limits', 'notice', 'clock']) if(k in c) state[k] = c[k];
  if('user_turn' in c) events.push({ user_turn: c.user_turn, chat: c.chat });
  if('box' in c) events.push({ box: c.box, chat: c.chat });
  if('clock' in c && clockFile) {
    if(c.clock == null) return remove(clockFile);
    const f = open(clockFile, 'w');
    f.puts(`${c.clock}\n`);
    f.close();
  }
}

/* what becomes of a prompt: { refuse, text, reply, delay_ms, chunks, switched } */
function send({ text }) {
  const { max_chars, cut_at, gap_s, window } = state.limits,
    at = now();
  if(max_chars && text.length > max_chars) return { refuse: 'The message is too long. Please shorten it.', keep: true };
  if(gap_s && log.length && at - log[log.length - 1].at < gap_s) return { refuse: 'You are sending messages too quickly. Please slow down.' };
  if(window?.count) {
    const recent = log.filter(e => at - e.at < window.seconds);
    if(recent.length >= window.count) return { refuse: `You have reached your daily message limit. Please try again in ${Math.ceil((recent[0].at + window.seconds - at) / 60)} minutes.` };
  }
  const t = cut_at ? text.slice(0, cut_at) : text;
  log.push({ text: t, at });
  const r = state.replies.find(r => !r.match || new RegExp(r.match).test(t));
  return { text: t, reply: r?.text, delay_ms: r?.delay_ms, chunks: r?.chunks, switched: state.notice == 'model_switched' };
}

/* the next event meant for the chat at `path`, and whether a challenge is up */
function poll(path) {
  const i = events.findIndex(e => !e.chat || path == `/c/${e.chat}`);
  return { captcha: state.notice == 'captcha', event: i < 0 ? null : events.splice(i, 1)[0] };
}

const json = v => new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json' } });

serve({
  hostname: '0.0.0.0',
  port,
  async fetch(req) {
    const url = new URL(req.url);
    if(url.pathname == '/control' && req.method == 'POST') return control(JSON.parse(await req.text())), json({ ok: true });
    if(url.pathname == '/send' && req.method == 'POST') return json(send(JSON.parse(await req.text())));
    if(url.pathname == '/log') return json(log);
    if(url.pathname == '/events') return json(poll(url.searchParams.get('path')));
    return new Response(page, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  },
});

console.log(`fake-site: http://localhost:${port}/`);
