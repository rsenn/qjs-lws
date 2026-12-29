/* log.js: one line per event of the running bridge, off until setLog() turns it on */
import fs from 'fs';
import process from 'process';

export const CATEGORIES = ['route', 'tab', 'chat', 'send', 'reply', 'error', 'http', 'cdp', 'state'];

const MAX_LINES = 20,
  MAX_CHARS = 500;

let fd = null; /* null = off, 2 = stderr */
let full = false; /* --verbose: payload blocks are not cut */
let day = ''; /* date of the last date line */

/* opens the destination. throws if FILE cannot be opened, so a wrong path shows at start */
export function setLog({ verbose = false, file = null, stderr = false } = {}) {
  if(fd !== null && fd !== 2) fs.closeSync(fd);
  /* numeric flags: with 'a', qjsm ignores the mode */
  const { O_WRONLY, O_CREAT, O_APPEND } = fs.constants;
  fd = file ? fs.openSync(file, O_WRONLY | O_CREAT | O_APPEND, 0o600) : verbose || stderr ? 2 : null;
  full = !!verbose;
  day = '';
}

export const logging = () => fd !== null;
export const verbose = () => logging() && full;

/* a value as one word: quoted when it holds a blank, a quote, = or is empty */
const word = v => (/^[^\s"=]+$/.test(String(v)) ? String(v) : JSON.stringify(String(v)));

const pad = (n, width = 2) => String(n).padStart(width, '0');

/* local time: the date goes on a line of its own */
export const formatDate = t => `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
export const formatTime = t => `${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}.${pad(t.getMilliseconds(), 3)}`;

/* the event is written as it is, the values of the fields are quoted where needed.
   payload lines go below, indented, so "grep -v '^ '" leaves the events */
export function formatLine(time, category, event, fields = {}, payload = []) {
  let s = `${formatTime(time)} ${category} ${event}`;
  for(const [k, v] of Object.entries(fields)) if(v !== undefined && v !== null) s += ` ${k}=${word(v)}`;
  for(const line of payload) s += `\n    ${line}`;
  return s + '\n';
}

/* TEXT as payload lines, each after PREFIX. long lines and long texts are cut unless verbose */
export function block(text, prefix = '') {
  let lines = String(text).split(/\r?\n/);
  if(!full) {
    const more = lines.length - MAX_LINES;
    lines = lines.slice(0, MAX_LINES).map(l => (l.length > MAX_CHARS ? `${l.slice(0, MAX_CHARS)} ... ${l.length - MAX_CHARS} more chars` : l));
    if(more > 0) lines.push(`... ${more} more lines`);
  }
  return lines.map(l => prefix + l);
}

export function log(category, event, fields, payload) {
  if(fd === null) return;
  try {
    const now = new Date(),
      date = formatDate(now);
    let s = formatLine(now, category, event, fields, payload);
    if(date != day) s = `---- ${(day = date)} ----\n` + s;
    if(fd === 2) process.stderr.write(s);
    else fs.writeSync(fd, s);
  } catch(e) {}
}
