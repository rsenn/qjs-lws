import { withListen } from './restart.js';

let failed = 0;

function t(name, got, want) {
  const ok = JSON.stringify(got) == JSON.stringify(want);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `: ${JSON.stringify(got)}`}`);
  if(!ok) failed++;
}

t('the port replaces --listen 0', withListen(['qjsm', 'cb', '--listen', '0', 'serve'], 4321), ['qjsm', 'cb', '--listen', '4321', 'serve']);
t('--listen is added if missing', withListen(['qjsm', 'cb', 'serve'], 8089), ['qjsm', 'cb', 'serve', '--listen', '8089']);

if(failed) throw new Error(`${failed} failed`);
