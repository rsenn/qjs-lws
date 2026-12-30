/** tests of images.js that need no browser: names, region, record */
import { freeName, imageRequest, parseRegion, readRecord } from './images.js';
import { exit } from 'std';

let failed = 0;
const check = (name, ok) => ok || (failed++, console.log('FAIL', name));
const throws = f => {
  try {
    f();
  } catch(e) {
    return true;
  }
  return false;
};

check('free name', freeName('a', () => false) == 'a');
check('taken name', freeName('a', n => n == 'a' || n == 'a-2') == 'a-3');
check('region', parseRegion('0,0.5,0.25,0.5').join() == '0,0.5,0.25,0.5');
for(const bad of ['1,2', '0,0,0,1', '0.5,0,0.6,1', 'a,0,1,1', '-0.1,0,1,1']) check(`region ${bad}`, throws(() => parseRegion(bad)));
const edit = imageRequest(['image-edit', 'p.txt', 'o'], '0,0,1,1');
check('edit request', edit.promptFile == 'p.txt' && edit.out == 'o' && edit.region.length == 4);
check('get request', imageRequest(['image-get', 'o']).promptFile === null);
for(const [words, region] of [[['image', 'o']], [['image-get', 'p', 'o']], [['imagine', 'o']], [['image', 'p', 'o'], '0,0,1,1']]) check(`request ${words}`, throws(() => imageRequest(words, region)));
check('no record', throws(() => readRecord('/nonexistent/x.jpeg')));

console.log(failed ? `${failed} failed` : 'ok');
exit(failed ? 1 : 0);
