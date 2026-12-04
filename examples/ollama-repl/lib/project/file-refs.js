/**
 * Detects file paths and glob patterns typed into a chat prompt (e.g. "fix
 * the bug in src/foo.js" or "review *.md") and reads their contents so they
 * can be attached to the outgoing message - the same "@file" convenience
 * Claude Code's own prompt does, just token-scanned instead of an explicit
 * `@` syntax.
 */
import { stat, S_IFREG } from 'os';
import { loadFile } from 'std';
import { globMatch, isGlobPattern, walk, fileMode } from '../match.js';
import { referenceFiles } from './reference-files.js';
import { directDependencies } from './imports.js';
import { toRelativePath } from '../paths.js';

/* A path-shaped token: contains a `/`, or a glob metacharacter, or ends in
   a plausible file extension. Deliberately permissive - false positives
   are filtered out below by actually trying to resolve them on disk. */
const TOKEN_RE = /[./]*[\w.\-\/*?[\]{}]*[\w*?\]][\w.\-\/*?[\]{}]*/g;

/* what goes into the message as text: a file over ATTACH_MAX_BYTES, generated or binary, or one past the count or total budget
   is only named (see formatFileRefs()) and the model reads it with read_file when it needs it */
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * The limits of one message's attachments for a model with a context window of `window` tokens (unknown: 16384):
 * about 8% of the window (3 characters per token), at least 8 KB and at most 64 KB; one file 40% of that (4 to
 * 20 KB); the file count one per 4 KB (2 to 12); a glob matching more files than `glob` is too broad and attaches
 * nothing. See "Attaching files named in a prompt" in doc/ARCHITECTURE.md.
 *
 * @param {number} [window]  context window in tokens
 * @returns {{ total: number, file: number, files: number, glob: number }}  bytes, bytes, count, count
 */
export function attachLimits(window) {
  const total = clamp(Math.round((window > 0 ? window : 16384) * 3 * 0.08), 8 * 1024, 64 * 1024);
  const files = clamp(Math.floor(total / 4096), 2, 12);

  return { total, file: clamp(Math.round(total * 0.4), 4 * 1024, 20 * 1024), files, glob: clamp(files + 2, 4, 14) };
}
/* largest file read just to count its lines for the reference (and to spot a binary) */
const COUNT_MAX_BYTES = 512 * 1024;
const MAX_REFS = 10;
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|pdf|zip|gz|xz|bz2|zst|tar|7z|so|o|a|dll|exe|bin|wasm|class|jar|mp[34]|mkv|mov|woff2?|ttf|otf|sqlite3?|db|cpio)$/i;
const GENERATED = /(^|\/)(node_modules|\.git|build[^/]*|dist|out)\/|\.min\.(js|css)$|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/;
const MAX_DIR_FILES = 4;
export const SOURCE_EXT = new Set(['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'c', 'h', 'cpp', 'hpp', 'html', 'css', 'md']);

/** a glob whose last path segment is only wildcards ("*", "**", "./*", "src/*", "**\/*", "lib/**"): it names no file */
export function isBareGlob(token) {
  const last = token.slice(token.lastIndexOf('/') + 1);
  return !/[A-Za-z0-9]/.test(last.replace(/\[[^\]]*\]|\{[^}]*\}|[*?]/g, ''));
}

function looksLikePath(token) {
  if(token.length < 2) return false;
  if(isGlobPattern(token)) {
    /* "***", "**", "./*" and "src/*" appear in make output and shell prose and would expand to every file: a
       wildcard must sit next to something literal in the file name ("*.js", "test-*") */
    return /[A-Za-z0-9]/.test(token) && !isBareGlob(token);
  }
  if(token.endsWith('/')) return true;
  if(token.includes('/')) return true;
  return /\.[A-Za-z0-9]{1,10}$/.test(token) && !/^\d+\.\d+$/.test(token); // skip bare "2.5"-style numbers
}

/** Up to `MAX_DIR_FILES` source files under `dir` (recursively) - a bare
    directory reference ending in "/" triggers this instead of a single-
    file lookup ("src/" -> a handful of its source files, not a literal
    file named "src/"). Ordered top-level-first (files directly in `dir`
    before anything in a subdirectory), then newest-first within each
    depth - representative of the directory's own top rather than
    whichever subdirectory happens to have the single newest file, and
    capped well below "every file in there" so a broad directory
    reference can't flood the request. */
function newestSourceFiles(dir, root) {
  const base = dir ? (root === '.' ? dir : `${root}/${dir}`) : root;
  const candidates = [];

  for(const path of walk(base, root)) {
    const rel = root === '.' ? path : path.slice(root.length + 1);
    const ext = rel.slice(rel.lastIndexOf('.') + 1).toLowerCase();

    if(!SOURCE_EXT.has(ext)) continue;

    const [st] = stat(root === '.' ? rel : `${root}/${rel}`);
    if(!st) continue;

    const withinDir = dir ? rel.slice(dir.length + 1) : rel;
    const depth = withinDir.split('/').length - 1; // 0 = directly in `dir`, 1 = one subdirectory down, ...

    candidates.push({ path: rel, mtime: st.mtime, depth });
  }

  candidates.sort((a, b) => a.depth - b.depth || b.mtime - a.mtime);

  return candidates.slice(0, MAX_DIR_FILES).map(c => c.path);
}

function stripPunctuation(token) {
  return token.replace(/^[,.;:()'"`]+/, '').replace(/[,.;:()'"`]+$/, '');
}

/**
 * Scans `text` for file/glob references, resolves them against `root`, and
 * returns `{ text, files }` - `files` is `[{ path, content, dependencies }]`
 * for every match that actually resolved to a readable regular file,
 * deduped, capped by `limits` (attachLimits(): they follow the model's
 * context window) so a runaway glob can't flood the request. `dependencies` is that file's own direct imports/
 * includes (paths only, see `directDependencies()` - `lib/project/imports.js`) -
 * not attached, just named, so the model can `read_file` whichever it
 * actually needs instead of every attached file dragging its dependency chain along
 * unasked. `text` is unchanged; callers combine it with `files` themselves
 * (see buildMessage() in repl.js) so detection stays independent of
 * formatting.
 */
export function extractFileRefs(text, root = '.', limits = attachLimits()) {
  const candidates = new Set();

  /* "lib/path/<function-name>.c" / "lib/{name}.c" are templates, not paths:
     without this the directory part ("lib/path/") alone was picked up and
     four arbitrary files from it attached. */
  const scanned = text.replace(/\S*[<{][^>}\s]*[>}]\S*/g, ' ');

  /* a glob only inside a double-quoted span with whitespace ("all *.js files are wrong") is prose, not a pattern */
  const prose = [...scanned.matchAll(/"(?=[^"\n]*\s)[^"\n]*"/g)].map(m => m[0]);
  const outside = new Set((prose.reduce((t, p) => t.replace(p, ' '), scanned).match(TOKEN_RE) ?? []).map(stripPunctuation));

  for(const raw of scanned.match(TOKEN_RE) ?? []) {
    const token = stripPunctuation(raw);
    if(!looksLikePath(token)) continue;
    if(prose.length && isGlobPattern(token) && !outside.has(token)) continue;
    candidates.add(token);
  }

  /* label (shown to the model, and used as the write-back path if the
     model echoes it in a "File:" block) -> the actual path to read from -
     the same for project files, but different for referenceFiles() entries
     (label is just the bare name, e.g. "quickjs.h"; the actual path is
     wherever that's installed or checked out). */
  const paths = new Map();
  /* the order the budget is spent in: literal files, then the matches of a narrow glob, then directory picks */
  const ranked = [new Map(), new Map(), new Map()];
  const broad = [];

  /* Labels eligible for directDependencies() below - every root-relative
     match (direct file, glob, directory pick), but not a referenceFiles()
     entry: those live outside `root` entirely (an installed/checked-out
     location), so resolving *their* imports/includes against `root`
     wouldn't mean anything. */
  const projectRelative = new Set();
  const referenceFilePaths = referenceFiles(root);

  for(const token of candidates) {
    if(token.endsWith('/')) {
      const dir = token.replace(/\/+$/, '');

      for(const p of newestSourceFiles(dir, root)) {
        ranked[2].set(p, root === '.' ? p : `${root}/${p}`);
        projectRelative.add(p);
      }
      continue;
    }

    if(isGlobPattern(token)) {
      const found = globMatch(token, root);

      if(found.length > limits.glob) {
        broad.push({ pattern: token, count: found.length });
        continue;
      }

      for(const p of found) {
        ranked[1].set(p, root === '.' ? p : `${root}/${p}`);
        projectRelative.add(p);
      }
      continue;
    }

    const full = root === '.' ? token : `${root}/${token}`;

    if(fileMode(full) === S_IFREG) {
      ranked[0].set(token, full);
      projectRelative.add(token);
    } else if(referenceFilePaths[token]) {
      ranked[0].set(token, referenceFilePaths[token]);
    }
  }

  for(const group of ranked) for(const [label, full] of group) if(!paths.has(label)) paths.set(label, full);

  const files = [];
  let totalBytes = 0;
  const skipped = [];
  const large = [];

  for(const [label, full] of paths) {
    const [st] = stat(full);

    if(!st || BINARY_EXT.test(label)) {
      skipped.push(label);
      continue;
    }

    const why = GENERATED.test(label) ? 'generated' : st.size > limits.file ? 'too large' : files.length >= limits.files || totalBytes + st.size > limits.total ? 'over the budget' : null;

    if(why) {
      /* named only: its size and lines tell the model whether to read it whole or by line range */
      const text = st.size <= COUNT_MAX_BYTES ? loadFile(full) : null;
      if(text?.includes('\0')) skipped.push(label);
      else large.push({ path: label, size: st.size, lines: text == null ? null : text.split('\n').length - (text.endsWith('\n') ? 1 : 0), why });
      continue;
    }

    const content = loadFile(full);
    if(content == null || content.includes('\0')) {
      skipped.push(label);
      continue;
    }

    const dependencies = projectRelative.has(label) ? directDependencies(label, content, root) : [];

    files.push({ path: label, content, dependencies });
    totalBytes += st.size;
  }

  return { files, skipped, large, broad };
}

const EXT_LANG = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  jsx: 'jsx',
  tsx: 'tsx',
  json: 'json',
  py: 'python',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  hpp: 'cpp',
  sh: 'bash',
  md: 'markdown',
  html: 'html',
  css: 'css',
  yml: 'yaml',
  yaml: 'yaml',
  log: 'text',
  txt: 'cmake',
  cmake: 'cmake',
  ac: 'aclocal',
  in: 'autotools',
  am: 'automake',
  'clang-format': 'yaml',
  crt: 'pem/x509',
  key: 'pem/x509',
  pem: 'pem',
  'sublime-project': 'json/sublime-text',
  'sublime-workspace': 'json/sublime-text',
  prettierrc: 'json',
  git: 'text',
  gitignore: 'magic',
  'cmake-format': 'magic',
  gitmodules: 'text',
  diff: 'diff',
  patch: 'diff',
  sqlite: 'sqlite',
  sqlite3: 'sqlite',
  project: 'xml/eclipse',
  cproject: 'xml/eclipse',
};

export function languageFor(path) {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  return EXT_LANG[ext] ?? '';
}

/** Renders `files` as "File: path" + fenced-code blocks (plus a
    dependencies note when `extractFileRefs()` found any - see its own
    doc comment), the same shape the assistant is instructed (see
    SYSTEM_PROMPT in repl.js) to reply with. */
/** "53 KB", "812 B", "1.4 MB" */
const fmtSize = n => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 102.4) / 10} KB` : `${Math.round(n / 104857.6) / 10} MB`);

/** the files that were not attached, by name in backticks with size and lines, and how to get at them */
export function formatFileRefs(large, broad = []) {
  if(!large?.length && !broad?.length) return '';

  const rows = broad.map(b => `- \`${b.pattern}\` matches ${b.count} files, none attached (too broad): name the files you mean, or use grep / list_directory`);
  if(!large?.length) return `Not attached:\n${rows.join('\n')}`;

  rows.push(...large.slice(0, MAX_REFS).map(f => `- \`${f.path}\` (${f.lines != null ? `${f.lines} lines, ` : ''}${fmtSize(f.size)}${f.why === 'too large' ? '' : `, ${f.why}`})`));
  if(large.length > MAX_REFS) rows.push(`- ... and ${large.length - MAX_REFS} more`);

  return `Not attached (too large, generated or over the size budget of this message): read the part you need with read_file (path, and start/end for a line range), do not guess what is in them:\n${rows.join('\n')}`;
}

export function formatFileBlocks(files, root) {
  return files
    .map(f => {
      const normalizedPath = toRelativePath(f.path, root);
      const deps = f.dependencies?.length ? `\n(imports/includes: ${f.dependencies.join(', ')} - read_file any of these you actually need)` : '';
      return `File: ${normalizedPath}\n\`\`\`${languageFor(f.path)}\n${f.content}\n\`\`\`${deps}`;
    })
    .join('\n\n');
}
