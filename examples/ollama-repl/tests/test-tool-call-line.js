import { toolCallLine } from '../lib/look.js';
import { stripAnsi, stringWidth } from 'terminal';

const t = stripAnsi(toolCallLine('read_file', { path: 'a/b.js', offset: 3 }, 80));
if(t !== '● read_file path=a/b.js offset=3') throw new Error(`got ${t}`);

const long = stripAnsi(toolCallLine('run_command', { command: 'x'.repeat(200) + '\nfoo' }, 60));
if(stringWidth(long) > 60 || !long.endsWith('…')) throw new Error(`not cut: ${long.length}`);

console.log('2 tests succeeded.');
