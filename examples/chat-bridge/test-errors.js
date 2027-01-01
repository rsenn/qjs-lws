import { badRequest, refusalResponse, SiteRefusal } from './errors.js';

let failed = 0;
const eq = (label, got, want) => {
  if(got !== want) { failed++; console.log('FAIL', label, got); } else console.log('ok  ', label);
};

eq('bad request', badRequest('no').status, 400);
eq('bad request status', badRequest('no', 'model_not_found', 404).status, 404);
const r = refusalResponse(new Error('x'), 2.5);
eq('retry-after', r.headers.get('retry-after'), '3');

if(failed) throw new Error(`test-errors: ${failed} failed`);
console.log('test-errors: ok');
