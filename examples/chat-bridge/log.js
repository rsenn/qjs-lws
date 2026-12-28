/* log.js: one line per event of the running bridge, off until setLog() turns it on */
import fs from 'fs';
import process from 'process';

export const CATEGORIES = ['route', 'tab', 'chat', 'send', 'reply', 'error'];

let fd = null; /* null = off, 2 = stderr */

/* opens the destination. throws if FILE cannot be opened, so a wrong path shows at start */
export function setLog({ verbose = false, file = null } = {}) {
  if(fd !== null && fd !== 2) fs.closeSync(fd);
  /* numeric flags: with 'a', qjsm ignores the mode */
  const { O_WRONLY, O_CREAT, O_APPEND } = fs.constants;
  fd = file ? fs.openSync(file, O_WRONLY | O_CREAT | O_APPEND, 0o600) : verbose ? 2 : null;
}

export const logging = () => fd !== null;

/* a value as one word: quoted when it holds a blank, a quote, = or is empty */
const word = v => (/^[^\s"=]+$/.test(String(v)) ? String(v) : JSON.stringify(String(v)));

export function formatLine(time, category, event, fields = {}) {
  let s = `${time.toISOString()} ${category} ${word(event)}`;
  for(const [k, v] of Object.entries(fields)) if(v !== undefined && v !== null) s += ` ${k}=${word(v)}`;
  return s + '\n';
}

export function log(category, event, fields) {
  if(fd === null) return;
  try {
    const line = formatLine(new Date(), category, event, fields);
    if(fd === 2) process.stderr.write(line);
    else fs.writeSync(fd, line);
  } catch(e) {}
}
