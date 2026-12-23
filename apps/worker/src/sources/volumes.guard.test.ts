import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Card safety, as a source guard: the files of the `volumes` source reach the file system through exactly the read-only calls
 * named below, and import no write API. A card is read in place by `DirSession` (which only reads); the only thing that ever alters a volume
 * is the Windows helper's `volume.eject`, sent by the Windows lister's `eject` alone. The Linux lister starts `lsblk` and opens a mount point for
 * listing only; its disk-service requests (udisks.ts) start `udisksctl` and nothing else, with two verbs, `mount` (read-only) and `unmount`, and never
 * a dialog, a power-off, a lock or a loop device.
 */
const FILES = ['volumes.ts', 'volume-lister.ts', 'volume-lister-win.ts', 'volume-lister-linux.ts', 'udisks.ts', 'volume-own-roots.ts'];
/** The Linux files that start a program by a name of their own, and the one each may start. The lister reaches `lsblk` through `runLsblk` and `udisksctl` through `udisks.ts`. */
const PROGRAM_OF: Record<string, string> = { 'udisks.ts': 'udisksctl' };
/** The only `udisksctl` verbs AIM ever issues. */
const UDISKS_VERBS = ['mount', 'unmount'];
/** Words that are `udisksctl` verbs or options AIM never uses, whether as a verb or as an argument. */
const FORBIDDEN_UDISKS_WORDS = /'(?:power-off|loop-setup|loop-delete|lock|unlock|eject|smart-simulate|monitor|dump|info|status|set-autoclear|--force)'/;

/** The one read-only call of `node:fs` each file may use: a `stat` of a drive root, for the Linux lister, opening a mount point for listing (`opendir`, then `close`), and for the source itself a `realpath` of a folder of AIM's (a link onto a drive). */
const READ_ONLY_CALLS: Record<string, string[]> = { 'volume-lister-linux.ts': ['promises.opendir'], 'volumes.ts': ['promises.realpath'] };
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
/** The `udisksctl` verbs the code builds an argument list for: a quoted word that is followed by `--block-device`. */
const udisksVerbs = (text: string): string[] => [...text.matchAll(/\[\s*'([a-z-]+)',\s*'--block-device'/g)].map((m) => m[1]!);
/** The argument lists of those requests that do not carry the no-dialog flag. */
const withoutNoDialog = (text: string): string[] =>
  [...text.matchAll(/\[\s*'[a-z-]+',\s*'--block-device'[^\]]*\]/g)].map((m) => m[0]).filter((list) => !list.includes('NO_DIALOG') && !list.includes("'--no-user-interaction'"));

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

  it.each(FILES)("%s never answers an eject as 'unsupported': a volume stays mounted until Windows ejects it", (file) => {
    expect(code(file)).not.toMatch(/reason:\s*'unsupported'/);
  });

  it('the Linux lister starts no program by a name of its own: its runner goes to lsblk (runLsblk) and to udisks.ts alone, and it never mounts, unmounts or signals anything but through udisks.ts', () => {
    const text = code('volume-lister-linux.ts');
    expect(programsRun(text)).toEqual([]);
    const through = [...text.matchAll(/\b(\w+)\(this\.deps\.run\b/g)].map((m) => m[1]!);
    expect(new Set(through)).toEqual(new Set(['runLsblk', 'udisksMount', 'udisksUnmount']));
    // Every use of the runner is one of those calls: no bare `this.deps.run(...)` and no other function is handed it.
    expect(text.match(/\bthis\.deps\.run\b/g)).toHaveLength(through.length);
    expect(text).not.toMatch(/'(?:mount|umount|unmount|blkid|blockdev|udisksctl|kill|sudo|eject)'/);
    expect(text).not.toMatch(/\b(?:spawn|execFile|exec|fork|kill)\w*\(/);
    // The one way it opens a mount point is for listing: a folder name alone, no flags, no write mode.
    const opens = [...text.matchAll(/\bopendir\(([^)]*)\)/g)].map((m) => m[1]!);
    expect(opens.length).toBeGreaterThan(0);
    for (const args of opens) expect(args).toMatch(/^\w+$/);
  });

  it.each(Object.keys(PROGRAM_OF))('%s starts exactly its one program, through the runner', (file) => {
    expect([...new Set(programsRun(code(file)))]).toEqual([PROGRAM_OF[file]]);
  });

  it('every other file of the volumes source starts no program at all', () => {
    for (const file of FILES.filter((name) => PROGRAM_OF[name] === undefined)) expect(programsRun(code(file)), file).toEqual([]);
  });

  it('the disk service is asked to mount and to unmount, and nothing else, and every request carries the no-dialog flag', () => {
    const text = code('udisks.ts');
    expect(udisksVerbs(text).toSorted()).toEqual(UDISKS_VERBS);
    expect(withoutNoDialog(text)).toEqual([]);
    expect(text).not.toMatch(FORBIDDEN_UDISKS_WORDS);
    expect(text.match(/'--options',\s*'ro'/g)).toHaveLength(1);
    for (const file of FILES.filter((name) => name !== 'udisks.ts')) expect(udisksVerbs(code(file)), file).toEqual([]);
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

  it('a power-off, a lock, a loop device or a request without the no-dialog flag in udisks.ts is found', () => {
    const planted = "const off = (node: string): string[] => ['power-off', '--block-device', node, NO_DIALOG];";
    expect(udisksVerbs(planted)).toEqual(['power-off']);
    expect(UDISKS_VERBS).not.toContain('power-off');
    expect(FORBIDDEN_UDISKS_WORDS.test(planted)).toBe(true);
    expect(FORBIDDEN_UDISKS_WORDS.test("run('udisksctl', ['loop-setup', '--file', f])")).toBe(true);
    expect(FORBIDDEN_UDISKS_WORDS.test("['lock', '--block-device', node]")).toBe(true);
    expect(withoutNoDialog("const m = ['mount', '--block-device', node, '--options', 'ro'];")).toHaveLength(1);
    expect(withoutNoDialog("const m = ['mount', '--block-device', node, NO_DIALOG];")).toEqual([]);
    expect(programsRun("await run('udisksctl', a); await run('sudo', b);")).toEqual(['udisksctl', 'sudo']);
  });

  it('comments are not code: a write word in a comment is no violation', () => {
    expect(writeWords(codeOf('// never rename or mkdir a card\n/* writeFile */\n * unlink'))).toEqual([]);
  });
});
