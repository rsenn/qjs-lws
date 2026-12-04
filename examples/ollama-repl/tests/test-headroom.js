/* test-headroom.js: the month budget left per platform and its effect on the rating of a model (ARCHITECTURE "Headroom") */
import { modelHeadroom, platformShares } from '../lib/gateway/headroom.js';
import { score } from '../lib/gateway/rating.js';

const check = (what, ok) => {
  if(!ok) throw new Error(`test-headroom: ${what}`);
};
const near = (a, b) => Math.abs(a - b) < 1e-9;

/* kilo has 5 % of its month left over two rows, openrouter 80 %, nvidia has no cap at all */
const rows = [
  { platform: 'kilo', modelId: 'a', used: 90, budget: 100 },
  { platform: 'kilo', modelId: 'b', used: 100, budget: 100 },
  { platform: 'kilo', modelId: 'c', used: 0, budget: 0 },
  { platform: 'openrouter', modelId: 'a', used: 20, budget: 100 },
  { platform: 'nvidia', modelId: 'a', used: 5, budget: 0 },
];
const shares = platformShares(rows);

check('kilo: the rows with a budget are summed', near(shares.get('kilo'), 1 - 190 / 200));
check('openrouter', near(shares.get('openrouter'), 0.8));
check('no budget: nothing is known', !shares.has('nvidia'));
check('memoised by the array', platformShares(rows) === shares);
check('not an array', platformShares(null).size === 0);
check('overspent is 0, not negative', platformShares([{ platform: 'x', used: 9, budget: 4 }]).get('x') === 0);

check('best of the platforms', near(modelHeadroom(['kilo', 'openrouter'], shares), 0.8));
check('one platform', near(modelHeadroom(['kilo'], shares), 0.05));
check('an unknown platform is skipped', near(modelHeadroom(['nvidia', 'kilo'], shares), 0.05));
check('none known', modelHeadroom(['nvidia'], shares) === null && modelHeadroom([], shares) === null && modelHeadroom(undefined, shares) === null);

/* the same model on the spent provider, on the fresh one, on both, and where nothing is known */
const now = 1e12;
const rate = h => score({}, { intelligence: 0.6, headroom: h }, now);
const onKilo = rate(modelHeadroom(['kilo'], shares));
const onOpenrouter = rate(modelHeadroom(['openrouter'], shares));
const onBoth = rate(modelHeadroom(['kilo', 'openrouter'], shares));
const unknown = rate(modelHeadroom(['nvidia'], shares));

check('a nearly spent provider rates lower than a fresh one', onKilo < onOpenrouter);
check('on both, the fresh one counts', onBoth === onOpenrouter);
check('no cap known: neither good nor bad', unknown === score({}, { intelligence: 0.6 }, now));
check('the steps', rate(0.05) === unknown - 10 && rate(0.2) === unknown - 4 && rate(0.5) === unknown && rate(0.9) === unknown + 2);
check('a much better model on the spent provider still wins', score({}, { intelligence: 0.9, headroom: 0.05 }, now) > score({}, { intelligence: 0.5, headroom: 0.9 }, now));

console.log('test-headroom: ok');
