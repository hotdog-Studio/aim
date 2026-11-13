import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Card safety, as a source guard (Task 193): the files of the `volumes` source reach the file system through exactly one call, a `stat`
 * of a drive root, and import no write API. A card is read in place by `DirSession` (which only reads); the only thing that ever alters a
 * volume is the device helper's `volume.eject`, sent by the lister's `eject` alone.
 */
const FILES = ['volumes.ts', 'volume-lister.ts', 'volume-lister-win.ts', 'volume-own-roots.ts'];

/** The file's code without its comment lines (`//`, `/*`, ` *`) and trailing `//` comments: what the words below are looked for in. */
const code = (file: string): string =>
  readFileSync(path.join(import.meta.dirname, file), 'utf8')
    .split('\n')
    .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
    .map((line) => line.replace(/\s\/\/.*$/, ''))
    .join('\n');

describe('the volumes source never writes to a card (source guard)', () => {
  it.each(FILES)('%s uses no file-system module but the one stat of a drive root', (file) => {
    const text = code(file);
    // Whatever is taken from node:fs, node:fs/promises or fs-extra style modules must be nothing, or `fs` for `fs.promises.stat` alone.
    const imports = [...text.matchAll(/from\s+'((?:node:)?fs(?:\/promises)?)'/g)].map((m) => m[0]);
    for (const line of imports) expect(line, `${file}: ${line}`).toMatch(/^from\s+'node:fs'$/);
    const members = [...text.matchAll(/\bfs\.([A-Za-z.]+)/g)].map((m) => m[1]);
    for (const member of members) expect(member, file).toBe('promises.stat');
  });

  it.each(FILES)('%s names no write, rename, delete, time-change or create call', (file) => {
    const text = code(file);
    const writes = text.match(/\b(writeFile|writeFileSync|appendFile|copyFile|rename|renameRetry|unlink|rmdir|rmSync|mkdir|mkdtemp|utimes|futimes|lutimes|truncate|ftruncate|symlink|chmod|chown|createWriteStream|writeSync|openSync|fsync)\b/g);
    expect(writes ?? []).toEqual([]);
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
});
