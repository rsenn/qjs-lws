/* test-edit-check.js: the pre-write rules of lib/agent/edit-check.js */
import { MAX_INSERT_LINES, editRejection, isCommentLine, isCommentOnly, repeatsChange } from '../lib/agent/edit-check.js';

const check = (what, ok) => {
  if(!ok) throw new Error(`test-edit-check: ${what}`);
};

check('repeat request', repeatsChange('add a comment to every function in path.h'));
check('single request', !repeatsChange('add a comment to slugify'));
check('all without a change verb', !repeatsChange('list all functions'));
check('comment-only task', isCommentOnly('Add a short comment above {item}'));
check('rename is not comment-only', !isCommentOnly('document and rename foo'));
check('comment lines', ['/* a */', ' * b', '// c', '# d', ''].every(isCommentLine) && !isCommentLine('int x;'));

const ins = (text, anchor = 'int foo(int a);') => ({ tool: 'insert_above', args: { path: 'a.h', anchor, text }, canForEach: false, usedForEach: false, nudged: false });

check('reads are never refused', editRejection({ ...ins('x'), tool: 'read_file', request: 'comment every function', canForEach: true }) === null);

/* L1 */
const rep = { request: 'add a comment to every function', canForEach: true };
let r = editRejection({ ...ins('/* c */'), ...rep });
check('first write of a repeated job is refused', r?.nudge === true && /for_each/.test(r.text));
check('once only', editRejection({ ...ins('/* c */'), ...rep, nudged: true }) === null);
check('not after for_each', editRejection({ ...ins('/* c */'), ...rep, usedForEach: true }) === null);
check('not where for_each is not offered', editRejection({ ...ins('/* c */'), ...rep, canForEach: false }) === null);
check('not for a single change', editRejection({ ...ins('/* c */'), request: 'comment slugify', canForEach: true }) === null);
check('edit_file is refused too', editRejection({ tool: 'edit_file', args: {}, ...rep })?.nudge === true);

/* L2 */
r = editRejection(ins('/* x */\n'.repeat(MAX_INSERT_LINES + 1)));
check('too many lines', /lines, more than/.test(r?.text));
check('the limit itself is fine', editRejection(ins('/* x */\n'.repeat(MAX_INSERT_LINES))) === null);

r = editRejection({ ...ins('int y;'), commentOnly: true });
check('code in a comment-only task', /not a comment: int y;/.test(r?.text));
check('comment in a comment-only task', editRejection({ ...ins('/* y */'), commentOnly: true }) === null);
check('code is fine otherwise', editRejection(ins('int y;')) === null);

r = editRejection({ ...ins('/* c */', 'int bar(int a);'), item: 'foo' });
check('anchor on a neighbour', /anchor does not contain it/.test(r?.text));
check('anchor on the item', editRejection({ ...ins('/* c */'), item: 'foo' }) === null);
check('a word, not a substring', editRejection({ ...ins('/* c */', 'int foobar(void);'), item: 'foo' }) !== null);
check('a path item is not checked', editRejection({ ...ins('/* c */', 'int bar(void);'), item: 'lib/path.h' }) === null);

console.log('test-edit-check: ok');
