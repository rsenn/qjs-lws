/* test-file-refs.js: small files are attached, big, generated and over-budget ones only named, binary ones skipped */
import { open } from 'std';
import * as os from 'os';
import { attachLimits, extractFileRefs, formatFileRefs, isBareGlob } from '../lib/project/file-refs.js';

const check = (what, ok) => {
  if(!ok) throw new Error(`test-file-refs: ${what}`);
};

/* a wildcard with nothing literal in the file name names no file */
for(const g of ['*', '**', '***', '?', '??', './*', '../*', '*/*', '**/*', 'src/*', 'lib/**', 'lib/**/*', '[ab]', '{a,b}', 'x/{a,b}']) check(`bare glob ${g}`, isBareGlob(g));
for(const g of ['*.js', 'test-*', 'src/*.c', '**/*.md', 'lib/*/x.js', 'a?', '[ab].c', '{a,b}.js']) check(`not bare ${g}`, !isBareGlob(g));

const big = attachLimits(128000);
const ATTACH_MAX_BYTES = big.file;

const root = `/tmp/ollama-repl-test-file-refs-${os.getpid?.() ?? 0}`;
os.mkdir(root, 0o755);
os.mkdir(`${root}/build`, 0o755);

const put = (name, text) => {
  const f = open(`${root}/${name}`, 'w');
  f.puts(text);
  f.close();
};

put('small.js', 'export const x = 1;\n');
put('big.c', 'int x;\n'.repeat(Math.ceil((ATTACH_MAX_BYTES + 100) / 7)));
put('build/out.js', 'x\n');
put('blob.dat', 'a\0b');
put('blob.png', 'png');

const { files, skipped, large } = extractFileRefs('see small.js big.c build/out.js blob.dat blob.png', root, attachLimits(128000));
check('small file attached', files.length === 1 && files[0].path === 'small.js');
check('big file named with lines and size', large.some(f => f.path === 'big.c' && f.why === 'too large' && f.lines > 1000));
check('generated file named, not attached', large.some(f => f.path === 'build/out.js' && f.why === 'generated'));
check('binary by content and by extension skipped', skipped.includes('blob.dat') && skipped.includes('blob.png'));
const text = formatFileRefs(large);
check('reference block names the path in backticks and read_file', text.includes('`big.c`') && /read_file/.test(text));
check('nothing to name gives nothing', formatFileRefs([]) === '');

/* the limits follow the context window: small, default, big, capped, unknown */
check('limits 16k', JSON.stringify(attachLimits(16384)) === JSON.stringify({ total: 8192, file: 4096, files: 2, glob: 4 }));
check('limits 128k', JSON.stringify(attachLimits(128000)) === JSON.stringify({ total: 30720, file: 12288, files: 7, glob: 9 }));
check('limits 1M are capped', JSON.stringify(attachLimits(1e6)) === JSON.stringify({ total: 65536, file: 20480, files: 12, glob: 14 }));
check('unknown window', JSON.stringify(attachLimits()) === JSON.stringify(attachLimits(16384)) && JSON.stringify(attachLimits(0)) === JSON.stringify(attachLimits(16384)));
check('a bigger window never gets less', [8000, 32000, 64000, 128000, 200000, 1e6].every((w, i, a) => !i || ['total', 'file', 'files', 'glob'].every(k => attachLimits(w)[k] >= attachLimits(a[i - 1])[k])));

const bare = extractFileRefs('make * ** *** ./* src/* **/* lib/** ... *** done', root, big);
check('bare wildcards expand to nothing and are not even named', bare.files.length === 0 && bare.large.length === 0 && bare.broad.length === 0);

/* a broad glob attaches nothing and is named once; literal files come before a narrow glob's matches; the budget is 6 files */
os.mkdir(`${root}/many`, 0o755);
for(let i = 0; i < 12; i++) put(`many/t${i}.js`, `export const a${i} = 1;\n`);
for(let i = 0; i < 3; i++) put(`few${i}.js`, 'x\n');
for(let i = 0; i < 8; i++) put(`lit${i}.c`, 'int x;\n');

const wide = extractFileRefs('check many/*.js please', root, big);
check('broad glob attaches nothing', wide.files.length === 0 && wide.large.length === 0 && wide.broad.length === 1 && wide.broad[0].count === 12);
check('broad glob is named once', formatFileRefs(wide.large, wide.broad).includes('`many/*.js` matches 12 files, none attached'));

const narrow = extractFileRefs('few*.js', root, big);
check('narrow glob attaches its matches', narrow.files.length === 3 && narrow.broad.length === 0);

/* a glob inside quoted prose is not a pattern; a quoted glob without whitespace, and a literal file in the prose, still count */
check('quoted prose glob attaches nothing', extractFileRefs('say "all few*.js files are wrong"', root, big).files.length === 0);
check('quoted glob without spaces attaches', extractFileRefs('look at "few*.js" now', root, big).files.length === 3);
check('glob outside the quoted prose still attaches', extractFileRefs('few*.js: "all few*.js files are wrong"', root, big).files.length === 3);
check('literal file inside quoted prose attaches', extractFileRefs('say "lit7.c is wrong"', root, big).files.length === 1);
check('an apostrophe hides nothing', extractFileRefs("don't skip few*.js, it's fine", root, big).files.length === 3);

const mix = extractFileRefs('few*.js and lit7.c', root, big);
check('literal file first', mix.files[0].path === 'lit7.c');

const all8 = 'lit0.c lit1.c lit2.c lit3.c lit4.c lit5.c lit6.c lit7.c';
const lots = extractFileRefs(all8, root, big);
check('at most 7 files at 128k', lots.files.length === 7 && lots.large.length === 1 && lots.large[0].why === 'over the budget');
const small = extractFileRefs(all8, root, attachLimits(16384));
check('2 files at 16k', small.files.length === 2 && small.large.length === 6);
check('a glob of 5 is broad at 16k but not at 128k', extractFileRefs('few*.js lit*.c', root, attachLimits(16384)).broad.length === 1 && extractFileRefs('few*.js', root, attachLimits(16384)).broad.length === 0 && extractFileRefs('lit*.c', root, big).broad.length === 0);

console.log('test-file-refs: ok');
