import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

/**
 * Card safety, as a source guard (Task 195, D63): no file of `sources/` but `after-import.ts` (the drop folder's step) makes a call that
 * can write, rename, delete, change the time of, truncate or create anything with a path that comes from a session's root. It is a guard
 * against the obvious regression, not a proof; `test/read-only.test.ts` is the proof (a card tree hashed and timestamped before and after
 * each kind of job). What the scan sees: a write-capable call (the names below, and `open` with a write flag) whose arguments name the
 * words `root`, `mount`, `mp`, `mountPoint`, `dir` or `folder` (what the sources call a card's folder), or a local `const`/`let` of the same file assigned from an expression that does. What it
 * cannot see: a path that reaches a write through a function parameter or an object field of another name, a call through an alias of
 * the function (`const w = writeFile`), a string built from a template that names no variable, and any file outside `sources/`.
 */
const SOURCES = import.meta.dirname;

/** The names of write-capable calls, in groups small enough for a readable regular expression (each stays far below Sonar's S5843 bound). */
const CALL_GROUPS: readonly string[] = [
  'writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|writeSync|fsync',
  'rename|renameSync|renameRetry|unlink|unlinkSync|rm|rmSync|rmdir|rmdirSync',
  'utimes|utimesSync|futimes|lutimes|truncate|truncateSync|ftruncate',
  'mkdir|mkdirSync|mkdtemp|mkdtempSync|symlink|link|chmod|chown',
  'copyFile|copyFileSync|cp|cpSync',
];
const CALLS: readonly RegExp[] = CALL_GROUPS.map((names) => new RegExp(String.raw`\b(?:${names})\s*\(`, 'g'));
const OPENS = /\bopen(?:Sync)?\s*\(/g;
/** A flag string that opens for writing, appending or both (`'w'`, `'wx'`, `'a+'`, `'r+'`) and the numeric flag names. */
const WRITE_FLAG_TEXT = /['"`](?:[wa]x?\+?|r\+)['"`]/;
const WRITE_FLAG_NAME = /O_(?:WRONLY|RDWR|CREAT|APPEND|TRUNC)/;

/** Words that mean "the card's root" in this directory: a session's `root`, a volume's `mount`, a block device's mount point, a drop or fake source's `dir` or `folder`. */
const SEEDS: readonly string[] = ['root', 'mount', 'mp', 'mountPoint', 'dir', 'folder'];

/**
 * The calls AIM makes on a mount point it owns: `mkdir` before the mount (the directory is AIM's own, on the host's file system, under its
 * mount root, and empty) and `rmdir` after the unmount (it fails on a directory that still holds anything). Neither touches a card's files.
 */
const ALLOWED: ReadonlyArray<{ file: string; call: string }> = [
  { file: 'block.ts', call: 'mkdir(mp, { recursive: true })' },
  { file: 'block.ts', call: 'rmdir(mp)' },
  // The camera and rclone sources download INTO a work folder of AIM's own (`dir` there is the destination under the job's work folder, not
  // the camera's or the remote's root): the card side of these two sources is read through gphoto2 and rclone, which AIM runs read-only.
  { file: 'camera/gphoto2-transport.ts', call: 'mkdir(dir, { recursive: true })' },
  { file: 'rclone.ts', call: 'mkdir(wanted.dir, { recursive: true })' },
  { file: 'rclone.ts', call: 'copyFile(this.deps.fs, wanted.src, wanted.dir, wanted.name, { IgnoreChecksum: false })' },
  // The drop folder's write test (Task 214, D116) makes one empty hidden file in the folder it is asked about and removes it, and removes an empty
  // leftover of its own name. It is asked only for a drop folder whose source moves or deletes after import (the save of one, its scans, its step)
  // and for the done folder inside it, never for a card, a camera or a remote; the source types that read only never call it.
  { file: 'write-test.ts', call: "open(file, 'wx')" },
  { file: 'write-test.ts', call: 'unlink(file)' },
];

/** The file's code: comment lines and trailing `//` comments removed (what the words are looked for in). */
function codeOf(text: string): string {
  return text
    .split('\n')
    .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
    .map((line) => line.replace(/\s\/\/.*$/, ''))
    .join('\n');
}

/** The text between the `(` at `open` and its matching `)` (the rest of the file when it never closes). */
function argsFrom(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

/** The expression after `=` up to the statement's `;` or end of line at depth 0. */
function expressionFrom(text: string, from: number): string {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if ('([{'.includes(c ?? '')) depth++;
    else if (')]}'.includes(c ?? '')) depth--;
    else if (depth <= 0 && (c === ';' || c === '\n')) return text.slice(from, i);
  }
  return text.slice(from);
}

const wordsOf = (text: string): string[] => text.match(/[A-Za-z_$][\w$]*/g) ?? [];

/** The words that stand for the card's root in this file: the seeds, and every `const`/`let` assigned from an expression that names one. */
function tainted(text: string): Set<string> {
  const names = new Set(SEEDS);
  const assignments = [...text.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=(?!=)/g)].map((m) => ({ name: m[1] ?? '', expression: expressionFrom(text, (m.index ?? 0) + m[0].length) }));
  for (let pass = 0; pass < 4; pass++) {
    for (const { name, expression } of assignments) {
      if (wordsOf(expression).some((word) => names.has(word))) names.add(name);
    }
  }
  return names;
}

/** A write-capable call found in a file, as `name(arguments)` on one line. */
interface Hit {
  call: string;
  args: string;
}

function hitsOf(text: string): Hit[] {
  const found: Hit[] = [];
  for (const re of CALLS) {
    for (const m of text.matchAll(re)) found.push({ call: m[0].slice(0, -1).trimEnd(), args: argsFrom(text, (m.index ?? 0) + m[0].length - 1) });
  }
  for (const m of text.matchAll(OPENS)) {
    const args = argsFrom(text, (m.index ?? 0) + m[0].length - 1);
    if (WRITE_FLAG_TEXT.test(args) || WRITE_FLAG_NAME.test(args)) found.push({ call: 'open', args });
  }
  return found;
}

/** The write-capable calls of `source` (a file's text) whose arguments derive from the card's root, as `file: call(args)`. */
export function violationsIn(file: string, source: string): string[] {
  const text = codeOf(source);
  const names = tainted(text);
  return hitsOf(text)
    .filter((hit) => wordsOf(hit.args).some((word) => names.has(word)))
    .map((hit) => `${hit.call}(${hit.args.replace(/\s+/g, ' ').trim()})`)
    .filter((call) => !ALLOWED.some((a) => a.file === file && a.call === call))
    .map((call) => `${file}: ${call}`);
}

const FILES = readdirSync(SOURCES, { recursive: true, encoding: 'utf8' })
  .map((name) => name.split(path.sep).join('/'))
  .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts') && name !== 'after-import.ts')
  .toSorted();

describe('no source but the drop folder’s after-import step writes under a card’s root (source guard)', () => {
  it('scans the sources directory: the card sources are among the files', () => {
    expect(FILES).toEqual(expect.arrayContaining(['block.ts', 'dir-session.ts', 'drop.ts', 'fake.ts', 'volumes.ts', 'volume-lister-win.ts', 'walk.ts']));
    expect(FILES).not.toContain('after-import.ts');
  });

  it.each(FILES)('%s has no write-capable call on a path from a root', (file) => {
    expect(violationsIn(file, readFileSync(path.join(SOURCES, file), 'utf8'))).toEqual([]);
  });

  it('the mount point calls of block.ts are the two it is allowed, and nothing else in the file is let through', () => {
    const text = readFileSync(path.join(SOURCES, 'block.ts'), 'utf8');
    // Without the allowance the same two calls are found: the allowance is what the guard is told, not what it cannot see.
    expect(violationsIn('elsewhere.ts', text).map((v) => v.replace(/^elsewhere\.ts: /, '')).toSorted()).toEqual(['mkdir(mp, { recursive: true })', 'rmdir(mp)']);
  });
});

describe('the scan finds a planted violation (so the guard above can fail)', () => {
  it.each([
    ['a lock file at the root', "await writeFile(path.join(session.root, '.aim-lock'), '');"],
    ['a time put back', 'await utimes(path.join(this.root, f.relpath), st.atime, st.mtime);'],
    ['a rename inside the card', 'await rename(path.join(root, a), path.join(root, b));'],
    ['a delete through a local name', 'const abs = path.join(root, f.relpath);\nawait unlink(abs);'],
    ['a delete through two local names', 'const base = volume.mount;\nconst abs = path.join(base, f.relpath);\nawait rm(abs, { force: true });'],
    ['a folder made at the root', "await mkdir(path.join(session.root, '.aim'), { recursive: true });"],
    ['a file opened for writing', "const h = await open(path.join(root, 'x'), 'w');"],
    ['a file opened read-write by number', 'const fd = openSync(path.join(root, x), constants.O_RDWR);'],
    ['a truncate', 'await truncate(path.join(this.root, rel), 0);'],
    ['a stream written at the root', "createWriteStream(path.join(root, 'out.bin'));"],
    ['a copy into the card', 'await copyFile(src, path.join(root, rel));'],
    ['a mode change', 'await chmod(path.join(root, rel), 0o666);'],
  ])('%s', (_name, code) => {
    expect(violationsIn('planted.ts', `function f() {\n  ${code}\n}\n`)).toHaveLength(1);
  });

  it.each([
    ['a read of the root', 'const names = await readdir(root);'],
    ['a file opened to read', "const h = await open(path.join(root, 'x'), 'r');"],
    ['a write that is not under a root', "await writeFile(path.join(workDir, 'x'), '');"],
    ['a comment', '// await writeFile(path.join(root, x), "");'],
    ['a word that only contains root', 'await unlink(mountRoot);'],
    ['a delete of a name from another source', 'await rm(file);'],
  ])('is quiet about %s', (_name, code) => {
    expect(violationsIn('planted.ts', `function f() {\n  ${code}\n}\n`)).toEqual([]);
  });
});

/**
 * The drop folder's write test makes a file, so who may reach it is fixed here (Task 214): only the drop source, the drop type's save check, the
 * after-import step and (for its predicate alone, to hide the test file from a walk) the walker import `write-test.ts`. A card, camera or remote
 * source that imported `canWrite` would pass the call scan above, because `canWrite` is not a name it looks for.
 */
const WRITE_TEST_IMPORTERS = ['sources/after-import.ts', 'sources/drop.ts', 'sources/index.ts', 'sources/walk.ts'];
const WORKER_SRC = path.join(SOURCES, '..');

/** What `text` imports from `write-test.ts`: the names, or undefined when it does not import it. */
export function writeTestImports(text: string): string[] | undefined {
  const found = [...text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+['"][^'"]*write-test(?:\.ts)?['"]/g)];
  if (found.length === 0) return /from\s+['"][^'"]*write-test(?:\.ts)?['"]/.test(text) ? ['*'] : undefined;
  return found.flatMap((m) => (m[1] ?? '').split(',').map((n) => n.trim().replace(/^type\s+/, '')).filter((n) => n !== ''));
}

/** The ways other than a static `import` that a file can reach `write-test.ts`: a dynamic `import()` and a re-export. */
export function writeTestLeaks(text: string): string[] {
  const leaks: string[] = [];
  if (/\bimport\s*\(\s*[`'"][^`'"]*write-test(?:\.ts)?[`'"]/.test(text)) leaks.push('import()');
  if (/\bexport\s+(?:type\s+)?(?:\*|\{[^}]*\})(?:\s+as\s+\w+)?\s+from\s+['"][^'"]*write-test(?:\.ts)?['"]/.test(text)) leaks.push('re-export');
  return leaks;
}

describe('only the drop folder’s own files import the write test', () => {
  const files = readdirSync(WORKER_SRC, { recursive: true, encoding: 'utf8' })
    .map((name) => name.split(path.sep).join('/'))
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts') && name !== 'sources/write-test.ts')
    .toSorted();

  it('is imported by after-import.ts, drop.ts, index.ts and walk.ts and by nothing else in the worker', () => {
    const importers = files.filter((name) => writeTestImports(readFileSync(path.join(WORKER_SRC, name), 'utf8')) !== undefined);
    expect(importers).toEqual(WRITE_TEST_IMPORTERS);
  });

  it('is imported by the walker for its predicate alone, never for canWrite', () => {
    expect(writeTestImports(readFileSync(path.join(SOURCES, 'walk.ts'), 'utf8'))).toEqual(['isWriteTestFile']);
  });

  it('finds an import of it, with or without the extension, by name or whole', () => {
    expect(writeTestImports("import { canWrite } from './write-test.ts';")).toEqual(['canWrite']);
    expect(writeTestImports("import type { WriteCheck } from '../sources/write-test';")).toEqual(['WriteCheck']);
    expect(writeTestImports("import * as t from './write-test.ts';")).toEqual(['*']);
    expect(writeTestImports("import { x } from './other.ts';")).toBeUndefined();
  });

  it('is reached by no dynamic import() and no re-export, in any file of the worker', () => {
    expect(files.filter((name) => writeTestLeaks(readFileSync(path.join(WORKER_SRC, name), 'utf8')).length > 0)).toEqual([]);
  });

  it.each([
    ['a dynamic import', "const { canWrite } = await import('./write-test.ts');", 'import()'],
    ['a dynamic import without the extension', 'const m = await import("../sources/write-test");', 'import()'],
    ['a dynamic import in a template literal', 'const m = await import(`./write-test.ts`);', 'import()'],
    ['a named re-export', "export { canWrite } from './write-test.ts';", 're-export'],
    ['a star re-export', "export * from './write-test.ts';", 're-export'],
    ['a type re-export', "export type { WriteCheck } from './write-test.ts';", 're-export'],
  ])('finds %s', (_name, code, kind) => {
    expect(writeTestLeaks(code)).toEqual([kind]);
  });

  it('finds nothing in an ordinary import or an unrelated export', () => {
    expect(writeTestLeaks("import { canWrite } from './write-test.ts'; export { x } from './other.ts';")).toEqual([]);
  });
});
