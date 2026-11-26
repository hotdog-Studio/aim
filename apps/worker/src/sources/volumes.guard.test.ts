import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Card safety, as a source guard (Task 193, 235): the files of the `volumes` source reach the file system through exactly the read-only calls
 * named below, and import no write API. A card is read in place by `DirSession` (which only reads); the only thing that ever alters a volume
 * is the Windows helper's `volume.eject`, sent by the Windows lister's `eject` alone. The Linux lister starts `lsblk` and nothing else, and
 * opens a mount point for listing only.
 */
const FILES = ['volumes.ts', 'volume-lister.ts', 'volume-lister-win.ts', 'volume-lister-linux.ts', 'volume-own-roots.ts'];

/** The one read-only call of `node:fs` each file may use: a `stat` of a drive root, and, for the Linux lister, opening a mount point for listing (`opendir`, then `close`). */
const READ_ONLY_CALLS: Record<string, string[]> = { 'volume-lister-linux.ts': ['promises.opendir'] };
const STAT = ['promises.stat'];

/** The file's code without its comment lines (`//`, `/*`, ` *`) and trailing `//` comments: what the words below are looked for in. */
const codeOf = (text: string): string =>
  text
    .split('\n')
    .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
    .map((line) => line.replace(/\s\/\/.*$/, ''))
    .join('\n');
const code = (file: string): string => codeOf(readFileSync(path.join(import.meta.dirname, file), 'utf8'));

/** The imports from a file-system module (node:fs, node:fs/promises or a bare spelling of either) in the code. */
const fsImports = (text: string): string[] => [...text.matchAll(/from\s+'((?:node:)?fs(?:\/promises)?)'/g)].map((m) => m[0]);
/** The members used through `fs.`. */
const fsMembers = (text: string): string[] => [...text.matchAll(/\bfs\.([A-Za-z.]+)/g)].map((m) => m[1]!);
/** The write, rename, delete, time-change or create calls the code names. */
const writeWords = (text: string): string[] =>
  text.match(/\b(writeFile|writeFileSync|appendFile|copyFile|rename|renameRetry|unlink|rmdir|rmSync|mkdir|mkdtemp|utimes|futimes|lutimes|truncate|ftruncate|symlink|chmod|chown|createWriteStream|writeSync|openSync|fsync)\b/g) ?? [];
/** The programs the code asks a runner to start: the first string of each `run(` call. */
const programsRun = (text: string): string[] => [...text.matchAll(/\brun\(\s*'([^']+)'/g)].map((m) => m[1]!);

describe('the volumes source never writes to a card (source guard)', () => {
  it.each(FILES)('%s uses no file-system module but the read-only call it needs', (file) => {
    const text = code(file);
    // Whatever is taken from node:fs, node:fs/promises or fs-extra style modules must be nothing, or `fs` for the named read-only calls alone.
    for (const line of fsImports(text)) expect(line, `${file}: ${line}`).toMatch(/^from\s+'node:fs'$/);
    const allowed = READ_ONLY_CALLS[file] ?? STAT;
    for (const member of fsMembers(text)) expect(allowed, `${file}: fs.${member}`).toContain(member);
  });

  it.each(FILES)('%s names no write, rename, delete, time-change or create call', (file) => {
    expect(writeWords(code(file))).toEqual([]);
  });

  it('only the lister sends volume.eject, and only from eject()', () => {
    for (const file of FILES) {
      const sends = [...code(file).matchAll(/'volume\.eject'/g)].length;
      expect(sends, file).toBe(file === 'volume-lister-win.ts' ? 2 : 0);
    }
    const win = code('volume-lister-win.ts');
    // One `has('volume.eject')` check and one request; the request sits in the `eject` method, after its checks.
    expect(win.match(/request\([^)]*'volume\.eject'/g)).toHaveLength(1);
    const ejectBody = win.slice(win.indexOf('async eject('), win.indexOf('private async standing('));
    expect(ejectBody).toContain("'volume.eject'");
  });

  it.each(FILES)("%s never answers an eject as 'unsupported' (R1119): a volume stays mounted until Windows ejects it", (file) => {
    expect(code(file)).not.toMatch(/reason:\s*'unsupported'/);
  });

  it('the Linux lister starts lsblk and no other program, and never mounts, unmounts or signals anything', () => {
    const text = code('volume-lister-linux.ts');
    expect(programsRun(text)).toEqual(['lsblk']);
    expect(text).not.toMatch(/'(?:mount|umount|blkid|blockdev|udisksctl|kill|sudo|eject)'/);
    expect(text).not.toMatch(/\b(?:spawn|execFile|exec|fork|kill)\w*\(/);
    // The one way it opens a mount point is for listing: a folder name alone, no flags, no write mode.
    const opens = [...text.matchAll(/\bopendir\(([^)]*)\)/g)].map((m) => m[1]!);
    expect(opens.length).toBeGreaterThan(0);
    for (const args of opens) expect(args).toMatch(/^\w+$/);
  });

  it('no file of the volumes source imports the module that makes a probe file (write-test.ts)', () => {
    for (const file of FILES) expect(code(file), file).not.toMatch(/write-test/);
  });
});

describe('what the guard refuses (planted code)', () => {
  const planted = [
    ['a write through fs.promises', "import fs from 'node:fs';\nawait fs.promises.writeFile(path.join(mount, 'x'), 'y');"],
    ['a rename', 'await rename(a, b);'],
    ['a delete', 'await unlink(file);'],
    ['a folder made', 'await mkdir(path.join(mount, "DCIM"));'],
    ['a time change', 'await utimes(file, 1, 1);'],
    ['an open for writing', "const handle = fs.promises.open(file, 'w');"],
  ] as const;

  it.each(planted)('%s is found by the write words or the fs members', (_name, text) => {
    const code = codeOf(text);
    const caught = writeWords(code).length > 0 || fsMembers(code).some((member) => !(READ_ONLY_CALLS['volume-lister-linux.ts'] ?? []).includes(member));
    expect(caught).toBe(true);
  });

  it('a file-system import other than node:fs is found', () => {
    expect(fsImports("import { opendir } from 'node:fs/promises';")).toEqual(["from 'node:fs/promises'"]);
    expect(fsImports("import fs from 'node:fs';")).toEqual(["from 'node:fs'"]);
  });

  it('a second program, or a signal, in the lister is found', () => {
    expect(programsRun("await this.deps.run('lsblk', a); await this.deps.run('mount', b);")).toEqual(['lsblk', 'mount']);
    expect("run('udisksctl', ['unmount'])").toMatch(/'(?:mount|umount|blkid|blockdev|udisksctl|kill|sudo|eject)'/);
  });

  it('comments are not code: a write word in a comment is no violation', () => {
    expect(writeWords(codeOf('// never rename or mkdir a card\n/* writeFile */\n * unlink'))).toEqual([]);
  });
});
