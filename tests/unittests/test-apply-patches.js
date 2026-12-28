/**
 * Regression test for BUGS apply-patches-glob-skips-0010:
 * patches/apply-patches.sh must apply patches numbered 0010 and up, and fail
 * when a patch does not apply.
 */
import { exit } from 'std';
import * as os from 'os';
import { tests, assertEquals, skip } from './tinytest.js';

const script = import.meta.url.replace(/^file:\/\//, '').replace(/[^\/]*$/, '') + '../../patches/apply-patches.sh';

/* a scratch tree with one file and a patch 0009 and 0010 on top of it */
const setup = `
d=$(mktemp -d) && trap 'rm -rf "$d"' EXIT && mkdir "$d/src" "$d/patches" && cd "$d/src" && git init -q . || exit 2
printf 'a\\n' >f && git add f
printf 'b\\n' >f && git diff >"$d/patches/0009-b.patch" && git add f
printf 'c\\n' >f && git diff >"$d/patches/0010-c.patch"
printf 'a\\n' >f && git add f
sh "$1" "$d/src" "$d/patches" >/dev/null && test "$(cat f)" = c
`;

/* a patch of a file which is not there, exits with the script's status */
const broken = `
d=$(mktemp -d) && trap 'rm -rf "$d"' EXIT && mkdir "$d/src" "$d/patches" && cd "$d/src" && git init -q . || exit 2
printf -- '--- a/f\\n+++ b/f\\n@@ -1 +1 @@\\n-a\\n+b\\n' >"$d/patches/0001-b.patch"
sh "$1" "$d/src" "$d/patches" >/dev/null 2>&1
`;

await tests({
  'patches from 0010 on are applied'() {
    const status = os.exec(['sh', '-c', setup, 'sh', script]);

    if(status == 2 || status == 127) skip('git is not available');
    assertEquals(0, status, 'exit status');
  },

  'a patch that does not apply fails the script'() {
    const status = os.exec(['sh', '-c', broken, 'sh', script]);

    if(status == 2 || status == 127) skip('git is not available');
    assertEquals(1, status, 'exit status');
  },
});

exit(0);
