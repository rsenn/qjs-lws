/* test-cause-of-status.js: the status and error code of a failure decide before its text does */
import { causeOfStatus, isTransientCause } from '../lib/failover/cause-of-status.js';
import { isTransient } from '../lib/failover/standby.js';
import { isTransientProbe } from '../lib/gateway/exploration.js';
import { diagnose } from '../lib/agent/diagnose.js';

const check = (what, ok) => {
  if(!ok) throw new Error(`test-cause-of-status: ${what}`);
};
const noWait = () => Promise.resolve();

check('429 is a limit', causeOfStatus(429) === 'rate-limited');
check('a code wins over the status', causeOfStatus(500, 'rate_limit_exceeded') === 'rate-limited');
check('502 upstream_error', causeOfStatus(502, 'upstream_error') === 'upstream');
check('401 is auth, not transient', causeOfStatus(401) === 'auth' && !isTransientCause('auth'));
check('nothing known: undefined', causeOfStatus(undefined, undefined) === undefined && causeOfStatus(418) === undefined);

/* the text says "connection" but the status says the request itself was refused: not transient */
check('a 400 is not retried because its text names a timeout', isTransient({ status: 400, message: 'bad request: timeout must be a number' }) === false);
check('503 is transient', isTransient({ status: 503, message: 'x' }));
check('no status: the text decides', isTransient({ message: 'connection reset' }));

check('a probe with a 429 is transient whatever its text', isTransientProbe({ ok: false, status: 429, error: 'nope' }));
check('a probe with a 401 is not', !isTransientProbe({ ok: false, status: 401, error: 'upstream timeout rate limit' }));
check('a probe without status falls back to the text', isTransientProbe({ ok: false, error: 'upstream timeout' }));

let d = await diagnose({ id: 'm', error: 'something odd', status: 502, code: 'upstream_error', wait: noWait });
check('diagnose takes the status', d.cause === 'upstream' && d.transient);
d = await diagnose({ id: 'm', error: 'rate limit upstream timeout', status: 401, wait: noWait });
check('a 401 stays auth although the text names a limit', d.cause === 'auth' && !d.transient);
d = await diagnose({ id: 'm', error: 'ignores the system prompt', status: 500, wait: noWait });
check('system-prompt text still wins', d.cause === 'system-prompt');

console.log('test-cause-of-status: ok');
