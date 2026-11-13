import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * A camera's card is read-only to AIM (Task 205, the first review focus), as a source guard: the two files of the USB camera source name
 * exactly four helper commands, `wpd.list`, `wpd.files`, `wpd.copy` and `wpd.cancel`, and no other (no `volume.eject`: a camera is not
 * ejected; no job command), and reach the file system through two calls, `lstat` of a finished copy and `utimes` of its time. The helper's
 * own source is held to read-only by `win-helper-wpd-source.test.ts`; this pins what the worker may ask of it.
 */
const FILES = ['wpd.ts', 'camera/wpd-transport.ts'];
const ALLOWED = ['wpd.cancel', 'wpd.copy', 'wpd.files', 'wpd.list'];

/** The file's code without its comment lines (`//`, `/*`, ` *`) and trailing `//` comments: what the words below are looked for in. */
const code = (file: string): string =>
  readFileSync(path.join(import.meta.dirname, file), 'utf8')
    .split('\n')
    .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
    .map((line) => line.replace(/\s\/\/.*$/, ''))
    .join('\n');

/** Every quoted string of the code that looks like a helper command (a word, a dot, a word). */
const commandsIn = (text: string): string[] => [...text.matchAll(/'((?:wpd|volume|job)\.[a-z.]+|hello)'/g)].map((m) => m[1] ?? '');

describe('the USB camera source asks the helper for reading only (source guard)', () => {
  it.each(FILES)('%s names no helper command but the four of a read-only camera', (file) => {
    const named = new Set(commandsIn(code(file)));
    expect([...named].filter((c) => !ALLOWED.includes(c))).toEqual([]);
  });

  it('the transport names all four, and the source file only wpd.list, to ask whether the helper has it: it otherwise just builds the transport', () => {
    expect([...new Set(commandsIn(code('camera/wpd-transport.ts')))].toSorted()).toEqual(ALLOWED);
    expect(commandsIn(code('wpd.ts'))).toEqual(['wpd.list']);
  });

  it.each(FILES)('%s never ejects, formats, deletes or writes a camera: no eject, delete, format, move or write word at all', (file) => {
    const found = code(file).match(/\b(eject|Eject|volume\.eject|delete|format|Format|formatStore|move|writeObject|CreateObject|SetValues|capture|configure|set-config)\b/g);
    expect(found ?? []).toEqual([]);
  });

  it.each(FILES)('%s takes from the file system module nothing but lstat and utimes', (file) => {
    const text = code(file);
    const imports = [...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*'(node:fs(?:\/promises)?|fs(?:\/promises)?)'/g)].map((m) => `${(m[1] ?? '').split(',').map((s) => s.trim()).filter(Boolean).toSorted().join(',')} from ${m[2]}`);
    expect(imports).toEqual(file === 'camera/wpd-transport.ts' ? ['lstat,utimes from node:fs/promises'] : []);
    // No namespace import either: it would let a write call in unseen.
    expect(text).not.toMatch(/import\s+\*\s+as\s+\w+\s+from\s+'(?:node:)?fs/);
  });

  it('the transport writes nothing but the time of a finished copy: one utimes, no other write call', () => {
    const text = code('camera/wpd-transport.ts');
    expect(text.match(/\butimes\s*\(/g)).toHaveLength(1);
    const writes = text.match(/\b(writeFile|writeFileSync|appendFile|copyFile|rename|renameRetry|unlink|rmdir|rm|rmSync|mkdir|mkdtemp|futimes|lutimes|truncate|ftruncate|symlink|chmod|chown|createWriteStream|writeSync|open|openSync|fsync)\s*\(/g);
    expect(writes ?? []).toEqual([]);
  });

  it('the copy request carries a device, its handles, the work folder and a tag, and nothing else', () => {
    const text = code('camera/wpd-transport.ts');
    expect(text).toContain("'wpd.copy', { ...args, tag }");
    expect(text).toContain('{ device, handles: [...byHandle.keys()], dir: workDir }');
  });
});
