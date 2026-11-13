import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { xsdErrors } from '../../test/helpers/ascmhl-xsd.ts';
import { hashFile } from '../hash.ts';
import { commandExists, run } from '../sys.ts';
import { appendGeneration, c4Of, entryProblem, pathProblem } from './ascmhl.ts';
import type { AscMhlCreator, AscMhlEntry } from './ascmhl.ts';

const FIXTURES = path.join(import.meta.dirname, '..', '..', 'test', 'fixtures', 'ascmhl');
const GEN_XSD = 'ASCMHL.xsd';

const T1 = new Date(Date.UTC(2026, 10, 7, 11, 55, 36));
const T2 = new Date(Date.UTC(2026, 10, 7, 12, 30, 5));
const T3 = new Date(Date.UTC(2026, 10, 8, 9, 0, 59));
const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);
const CREATOR: AscMhlCreator = { tool: 'AIM', version: '1.13.0', host: 'ingest-01', jobId: 42 };
const HASH_A = '6bba86c7e069f56d5a10b435f1c8e49c';
const HASH_B = 'd06015dfa1a0e8057d187c6c5c0c0ee1';
const HASH_C = '00000000000000000000000000000001';

let dir: string;
let root: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-ascmhl-'));
  root = path.join(dir, 'Trip');
  await mkdir(root);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function entry(relpath: string, xxh128 = HASH_A, size = 6, mtime = MTIME): AscMhlEntry {
  return { relpath, size, mtime, xxh128 };
}

const mhlDir = () => path.join(root, 'ascmhl');
const chainFile = () => path.join(mhlDir(), 'ascmhl_chain.xml');
const generationFiles = async () =>
  (await readdir(mhlDir())).filter((f) => f.endsWith('.mhl')).sort((a, b) => a.localeCompare(b));
const text = (file: string) => readFile(file, 'utf8');
const pathsIn = (xml: string) => [...xml.matchAll(/<path[^>]*>([^<]*)<\/path>/g)].map((m) => m[1]);

describe('appendGeneration: the first generation', () => {
  it('names the file NNNN_<folder>_<UTC timestamp>.mhl in <root>/ascmhl', async () => {
    await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    expect(await generationFiles()).toEqual(['0001_Trip_2026-11-07_115536Z.mhl']);
  });

  it('writes the chain file beside it and nothing else', async () => {
    await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    expect(await readdir(mhlDir())).toEqual(['0001_Trip_2026-11-07_115536Z.mhl', 'ascmhl_chain.xml']);
  });

  it('writes nothing outside <root>/ascmhl', async () => {
    await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    expect(await readdir(root)).toEqual(['ascmhl']);
  });

  it('validates against the ASC MHL XSD', async () => {
    const made = await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    expect(await xsdErrors(path.join(root, made.file), 'generation')).toEqual([]);
  });

  it('writes a chain file that validates against the directory XSD', async () => {
    await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    expect(await xsdErrors(chainFile(), 'chain')).toEqual([]);
  });

  it('returns the generation number', async () => {
    const made = await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    expect(made.number).toBe(1);
  });

  it('returns the generation file relative to the root, with forward slashes', async () => {
    const made = await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    expect(made.file).toBe('ascmhl/0001_Trip_2026-11-07_115536Z.mhl');
  });

  it('returns how many entries it wrote', async () => {
    const made = await appendGeneration(root, [entry('a.txt'), entry('b.txt')], CREATOR, { now: () => T1 });
    expect(made.entries).toBe(2);
  });

  it('records the file path, size, last-modified time and xxh128 of an entry', async () => {
    await appendGeneration(root, [entry('A/a.txt', HASH_A, 1234, MTIME)], CREATOR, { now: () => T1 });
    const xml = await text(path.join(mhlDir(), '0001_Trip_2026-11-07_115536Z.mhl'));
    expect(xml).toContain(
      '<path size="1234" lastmodificationdate="2026-10-23T14:30:12+00:00">A/a.txt</path>\n      <xxh128 action="original">' +
        HASH_A +
        '</xxh128>',
    );
  });

  it('keeps the milliseconds of a last-modified time that has them', async () => {
    await appendGeneration(root, [entry('a.txt', HASH_A, 6, MTIME + 250)], CREATOR, { now: () => T1 });
    const xml = await text(path.join(mhlDir(), '0001_Trip_2026-11-07_115536Z.mhl'));
    expect(xml).toContain('lastmodificationdate="2026-10-23T14:30:12.250+00:00"');
  });

  it('writes the xxh128 in lower case', async () => {
    await appendGeneration(root, [entry('a.txt', HASH_A.toUpperCase())], CREATOR, { now: () => T1 });
    const xml = await text(path.join(mhlDir(), '0001_Trip_2026-11-07_115536Z.mhl'));
    expect(xml).toContain(`>${HASH_A}</xxh128>`);
  });

  it('lists the entries sorted by path', async () => {
    await appendGeneration(root, [entry('b.txt'), entry('A/z.txt'), entry('A/a.txt')], CREATOR, { now: () => T1 });
    const xml = await text(path.join(mhlDir(), '0001_Trip_2026-11-07_115536Z.mhl'));
    expect(pathsIn(xml)).toEqual(['A/a.txt', 'A/z.txt', 'b.txt']);
  });

  it('writes the creator info: the date, host, tool with its version, and the job id', async () => {
    await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    const xml = await text(path.join(mhlDir(), '0001_Trip_2026-11-07_115536Z.mhl'));
    expect(xml).toContain(
      [
        '  <creatorinfo>',
        '    <creationdate>2026-11-07T11:55:36+00:00</creationdate>',
        '    <hostname>ingest-01</hostname>',
        '    <tool version="1.13.0">AIM</tool>',
        '    <comment>AIM job 42</comment>',
        '  </creatorinfo>',
      ].join('\n'),
    );
  });

  it('declares the file a transfer, which it is', async () => {
    await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    const xml = await text(path.join(mhlDir(), '0001_Trip_2026-11-07_115536Z.mhl'));
    expect(xml).toContain('<process>transfer</process>');
  });

  it('ignores the ascmhl folder and .DS_Store the way the reference tool does', async () => {
    await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    const xml = await text(path.join(mhlDir(), '0001_Trip_2026-11-07_115536Z.mhl'));
    expect(xml).toContain(
      '<ignore>\n      <pattern>.DS_Store</pattern>\n      <pattern>ascmhl</pattern>\n      <pattern>ascmhl/</pattern>\n    </ignore>',
    );
  });

  it('adds the ignore patterns the caller names', async () => {
    await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1, ignore: ['.aim-manifest.xxh128'] });
    const xml = await text(path.join(mhlDir(), '0001_Trip_2026-11-07_115536Z.mhl'));
    expect(xml).toContain('<pattern>.aim-manifest.xxh128</pattern>');
  });

  it('validates with ignore patterns', async () => {
    const made = await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1, ignore: ['*.tmp'] });
    expect(await xsdErrors(path.join(root, made.file), 'generation')).toEqual([]);
  });

  it('uses the real clock when no clock is injected', async () => {
    const before = Date.now();
    const made = await appendGeneration(root, [entry('a.txt')], CREATOR);
    const year = Number(path.basename(made.file).split('_')[2]?.slice(0, 4));
    expect(year).toBeGreaterThanOrEqual(new Date(before).getUTCFullYear());
  });
});

describe('appendGeneration: escaping and odd names', () => {
  it('escapes markup characters in a path and validates', async () => {
    const made = await appendGeneration(root, [entry('A&B/<c> "d".txt')], CREATOR, { now: () => T1 });
    expect(await xsdErrors(path.join(root, made.file), 'generation')).toEqual([]);
  });

  it('writes the escaped path', async () => {
    await appendGeneration(root, [entry('A&B/<c> "d".txt')], CREATOR, { now: () => T1 });
    const xml = await text(path.join(mhlDir(), '0001_Trip_2026-11-07_115536Z.mhl'));
    expect(pathsIn(xml)).toEqual(['A&amp;B/&lt;c&gt; "d".txt']);
  });

  it('escapes the host name and the tool version', async () => {
    const creator = { ...CREATOR, host: 'a<b>&c', version: '1"2' };
    await appendGeneration(root, [entry('a.txt')], creator, { now: () => T1 });
    const xml = await text(path.join(mhlDir(), '0001_Trip_2026-11-07_115536Z.mhl'));
    expect(xml).toContain('<hostname>a&lt;b&gt;&amp;c</hostname>\n    <tool version="1&quot;2">AIM</tool>');
  });

  it('keeps non-ASCII paths as they are, in UTF-8', async () => {
    await appendGeneration(root, [entry('Café/日本.txt')], CREATOR, { now: () => T1 });
    const xml = await text(path.join(mhlDir(), '0001_Trip_2026-11-07_115536Z.mhl'));
    expect(pathsIn(xml)).toEqual(['Café/日本.txt']);
  });

  it.runIf(process.platform !== 'win32')('takes the folder name from the root, whatever characters it has (POSIX only: a Windows folder cannot be named with : or ?)', async () => {
    const odd = path.join(dir, 'My: Trip?');
    await mkdir(odd);
    const made = await appendGeneration(odd, [entry('a.txt')], CREATOR, { now: () => T1 });
    expect(made.file).toBe('ascmhl/0001_My_ Trip__2026-11-07_115536Z.mhl');
  });

  it('accepts a root with a trailing separator', async () => {
    const made = await appendGeneration(root + path.sep, [entry('a.txt')], CREATOR, { now: () => T1 });
    expect(made.file).toBe('ascmhl/0001_Trip_2026-11-07_115536Z.mhl');
  });
});

describe('appendGeneration: refusing what the format cannot hold', () => {
  const attempt = (entries: AscMhlEntry[]) => appendGeneration(root, entries, CREATOR, { now: () => T1 });

  it('refuses an empty list', async () => {
    await expect(attempt([])).rejects.toThrow(/no files/i);
  });
  it('refuses an absolute path', async () => {
    await expect(attempt([entry('/etc/passwd')])).rejects.toThrow(/relative/i);
  });
  it('refuses a Windows drive path', async () => {
    await expect(attempt([entry('C:/x.txt')])).rejects.toThrow(/relative/i);
  });
  it('refuses a path that climbs out of the root', async () => {
    await expect(attempt([entry('a/../../x.txt')])).rejects.toThrow(/relative/i);
  });
  it('refuses a dot segment', async () => {
    await expect(attempt([entry('./a.txt')])).rejects.toThrow(/relative/i);
  });
  it('refuses a backslash', async () => {
    await expect(attempt([entry(String.raw`a\b.txt`)])).rejects.toThrow(/relative/i);
  });
  it('refuses an empty segment', async () => {
    await expect(attempt([entry('a//b.txt')])).rejects.toThrow(/relative/i);
  });
  it('refuses a path inside the ascmhl folder', async () => {
    await expect(attempt([entry('ascmhl/x.mhl')])).rejects.toThrow(/ascmhl/i);
  });
  it('refuses a control character in a path', async () => {
    await expect(attempt([entry('a\u0001b.txt')])).rejects.toThrow(/control/i);
  });
  it('refuses a lone surrogate in a path', async () => {
    await expect(attempt([entry('a\ud800b.txt')])).rejects.toThrow(/unicode/i);
  });
  it('refuses a hash that is not 32 hex digits', async () => {
    await expect(attempt([entry('a.txt', 'abc')])).rejects.toThrow(/xxh128/i);
  });
  it('refuses a negative size', async () => {
    await expect(attempt([entry('a.txt', HASH_A, -1)])).rejects.toThrow(/size/i);
  });
  it('refuses a fractional size', async () => {
    await expect(attempt([entry('a.txt', HASH_A, 1.5)])).rejects.toThrow(/size/i);
  });
  it('refuses a time that is not a number', async () => {
    await expect(attempt([entry('a.txt', HASH_A, 6, Number.NaN)])).rejects.toThrow(/time/i);
  });
  it('refuses the same path twice', async () => {
    await expect(attempt([entry('a.txt'), entry('a.txt', HASH_B)])).rejects.toThrow(/twice/i);
  });

  it('writes nothing when it refuses', async () => {
    await attempt([entry('a.txt'), entry('/x')]).catch(() => undefined);
    await expect(readdir(root)).resolves.toEqual([]);
  });
});

describe('appendGeneration: the chain over one, two and three generations', () => {
  async function three() {
    const first = await appendGeneration(root, [entry('a.txt'), entry('A/b.txt', HASH_B)], CREATOR, { now: () => T1 });
    const second = await appendGeneration(root, [entry('c.txt', HASH_C)], { ...CREATOR, jobId: 43 }, { now: () => T2 });
    const third = await appendGeneration(root, [entry('d.txt', HASH_C)], { ...CREATOR, jobId: 44 }, { now: () => T3 });
    return [first, second, third];
  }

  it('numbers the generations 1, 2, 3', async () => {
    expect((await three()).map((g) => g.number)).toEqual([1, 2, 3]);
  });

  it('names the three files by number, folder and timestamp', async () => {
    await three();
    expect(await generationFiles()).toEqual([
      '0001_Trip_2026-11-07_115536Z.mhl',
      '0002_Trip_2026-11-07_123005Z.mhl',
      '0003_Trip_2026-11-08_090059Z.mhl',
    ]);
  });

  it('lists in the chain every generation file, in order', async () => {
    await three();
    expect(pathsIn(await text(chainFile()))).toEqual(await generationFiles());
  });

  it('numbers the chain entries with sequencenr', async () => {
    await three();
    const nrs = [...(await text(chainFile())).matchAll(/sequencenr="(\d+)"/g)].map((m) => m[1]);
    expect(nrs).toEqual(['1', '2', '3']);
  });

  it('keeps a chain that validates after each generation', async () => {
    const errors: string[][] = [];
    await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    errors.push(await xsdErrors(chainFile(), 'chain'));
    await appendGeneration(root, [entry('b.txt')], CREATOR, { now: () => T2 });
    errors.push(await xsdErrors(chainFile(), 'chain'));
    await appendGeneration(root, [entry('c.txt')], CREATOR, { now: () => T3 });
    errors.push(await xsdErrors(chainFile(), 'chain'));
    expect(errors).toEqual([[], [], []]);
  });

  it('writes three generation files that all validate', async () => {
    const made = await three();
    const errors = await Promise.all(made.map((g) => xsdErrors(path.join(root, g.file), 'generation')));
    expect(errors).toEqual([[], [], []]);
  });

  it('puts in the chain the C4 of each generation file as it was written', async () => {
    await three();
    const files = await generationFiles();
    const c4s = await Promise.all(files.map(async (f) => c4Of(await readFile(path.join(mhlDir(), f)))));
    const inChain = [...(await text(chainFile())).matchAll(/<c4>([^<]*)<\/c4>/g)].map((m) => m[1]);
    expect(inChain).toEqual(c4s);
  });

  it('returns the C4 of the generation file it wrote', async () => {
    const [first] = await three();
    expect(first?.c4).toBe(c4Of(await readFile(path.join(root, first?.file ?? ''))));
  });

  it('lists in a later generation only the files handed to it', async () => {
    await three();
    const second = await text(path.join(mhlDir(), '0002_Trip_2026-11-07_123005Z.mhl'));
    expect(pathsIn(second)).toEqual(['c.txt']);
  });

  it('leaves an earlier generation file untouched when it appends the next', async () => {
    await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    const before = await readFile(path.join(mhlDir(), '0001_Trip_2026-11-07_115536Z.mhl'));
    await appendGeneration(root, [entry('b.txt')], CREATOR, { now: () => T2 });
    expect(await readFile(path.join(mhlDir(), '0001_Trip_2026-11-07_115536Z.mhl'))).toEqual(before);
  });

  it('records each generation its own job id', async () => {
    await three();
    const third = await text(path.join(mhlDir(), '0003_Trip_2026-11-08_090059Z.mhl'));
    expect(third).toContain('<comment>AIM job 44</comment>');
  });

  it('keeps the chain entries it did not write exactly as they were', async () => {
    await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    const firstEntry = (await text(chainFile())).match(/<hashlist sequencenr="1">[\s\S]*?<\/hashlist>/)?.[0];
    await appendGeneration(root, [entry('b.txt')], CREATOR, { now: () => T2 });
    expect(await text(chainFile())).toContain(firstEntry);
  });

  it('numbers the next generation from the chain, not from a counter', async () => {
    await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    const again = await appendGeneration(root, [entry('b.txt')], CREATOR, { now: () => T2 });
    expect(again.number).toBe(2);
  });
});

describe('appendGeneration: an ascmhl folder it did not just make', () => {
  it('numbers from the generation files when the chain file is missing', async () => {
    await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    await rm(chainFile());
    const again = await appendGeneration(root, [entry('b.txt')], CREATOR, { now: () => T2 });
    expect(again.number).toBe(2);
  });

  it('rebuilds a missing chain file to list every generation file', async () => {
    await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    await rm(chainFile());
    await appendGeneration(root, [entry('b.txt')], CREATOR, { now: () => T2 });
    expect(pathsIn(await text(chainFile()))).toEqual(await generationFiles());
  });

  it('adds to the chain a generation file the chain does not list yet', async () => {
    await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    const chain = await text(chainFile());
    const second = await appendGeneration(root, [entry('b.txt')], CREATOR, { now: () => T2 });
    await writeFile(chainFile(), chain); // a crash between the .mhl and the chain
    const third = await appendGeneration(root, [entry('c.txt')], CREATOR, { now: () => T3 });
    expect([second.number, third.number]).toEqual([2, 3]);
  });

  it('lists the adopted generation file in the chain', async () => {
    await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    const chain = await text(chainFile());
    await appendGeneration(root, [entry('b.txt')], CREATOR, { now: () => T2 });
    await writeFile(chainFile(), chain);
    await appendGeneration(root, [entry('c.txt')], CREATOR, { now: () => T3 });
    expect(pathsIn(await text(chainFile()))).toEqual(await generationFiles());
  });

  it('refuses a chain file it cannot read', async () => {
    await mkdir(mhlDir());
    await writeFile(chainFile(), '<ascmhldirectory><hashlist/></ascmhldirectory>');
    await expect(appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 })).rejects.toThrow(/chain/i);
  });

  it('leaves an unreadable chain file as it was', async () => {
    await mkdir(mhlDir());
    await writeFile(chainFile(), 'garbage');
    await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 }).catch(() => undefined);
    expect(await text(chainFile())).toBe('garbage');
  });

  it('leaves no temporary file behind', async () => {
    await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    expect((await readdir(mhlDir())).filter((f) => f.includes('.tmp'))).toEqual([]);
  });

  it('clears the temporary files a crashed run left in the ascmhl folder', async () => {
    await mkdir(mhlDir());
    await writeFile(path.join(mhlDir(), '0009_Old_2020-01-01_000000Z.mhl.tmp'), 'half');
    await writeFile(path.join(mhlDir(), 'ascmhl_chain.xml.tmp'), 'half');
    await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    expect(await readdir(mhlDir())).toEqual(['0001_Trip_2026-11-07_115536Z.mhl', 'ascmhl_chain.xml']);
  });

  it('leaves a file that is not a temporary file alone', async () => {
    await mkdir(mhlDir());
    await writeFile(path.join(mhlDir(), 'notes.txt'), 'keep');
    await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    expect(await readdir(mhlDir())).toContain('notes.txt');
  });

  it('continues a chain another tool wrote: the upstream example', async () => {
    await mkdir(mhlDir());
    for (const name of ['0001_TEST01_2019-10-11_155603.mhl', 'ascmhl_chain.xml']) {
      await writeFile(path.join(mhlDir(), name), await readFile(path.join(FIXTURES, name)));
    }
    const made = await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    expect(pathsIn(await text(chainFile()))).toEqual(['0001_TEST01_2019-10-11_155603.mhl', path.basename(made.file)]);
  });

  it('numbers the generation after the upstream example chain as the second', async () => {
    await mkdir(mhlDir());
    for (const name of ['0001_TEST01_2019-10-11_155603.mhl', 'ascmhl_chain.xml']) {
      await writeFile(path.join(mhlDir(), name), await readFile(path.join(FIXTURES, name)));
    }
    const made = await appendGeneration(root, [entry('a.txt')], CREATOR, { now: () => T1 });
    expect(made.number).toBe(2);
  });
});

describe('pathProblem', () => {
  it('is undefined for a path the writer takes, odd names and non-ASCII included', () => {
    expect(['A/a b&c.txt', 'Ünï/名前.mp4', "it's.txt"].map(pathProblem)).toEqual([undefined, undefined, undefined]);
  });

  it('says why the writer would refuse a path: a control character, a lone surrogate, not relative, inside ascmhl/', () => {
    const problems = ['a\u0001b.txt', 'a\ud800.txt', '/abs.txt', 'a\\b.txt', 'a/../b.txt', 'ascmhl/x.mhl'].map(pathProblem);
    expect(problems.every((p) => typeof p === 'string' && p.length > 0)).toBe(true);
  });

  it('agrees with appendGeneration: a path it refuses is one the writer throws for', async () => {
    const odd = 'a\u0001b.txt';
    await expect(appendGeneration(root, [entry(odd)], CREATOR, { now: () => T1 })).rejects.toThrow(pathProblem(odd));
  });
});

describe('entryProblem', () => {
  /** One entry for each shape the writer refuses: a size, an xxh128, a time or a path it cannot hold. */
  const REFUSED: readonly (readonly [string, AscMhlEntry])[] = [
    ['a negative size', entry('a.txt', HASH_A, -1)],
    ['a fractional size', entry('a.txt', HASH_A, 1.5)],
    ['a size beyond the safe integers', entry('a.txt', HASH_A, 2 ** 53)],
    ['a size that is not a number', entry('a.txt', HASH_A, Number.NaN)],
    ['a hash that is too short', entry('a.txt', 'abc123')],
    ['a hash with a letter outside hex', entry('a.txt', 'g'.repeat(32))],
    ['an empty hash', entry('a.txt', '')],
    ['a time that is not finite', entry('a.txt', HASH_A, 6, Number.NaN)],
    ['a time beyond the Date range', entry('a.txt', HASH_A, 6, 8.64e15 + 1)],
    ['a time in the year 10000', entry('a.txt', HASH_A, 6, Date.UTC(10_000, 0, 1))],
    ['a time before the year 0', entry('a.txt', HASH_A, 6, -62_167_219_200_001)],
    ['a path with a control character', entry('a\u0001b.txt')],
    ['a path with a lone surrogate', entry('a\ud800.txt')],
    ['an absolute path', entry('/abs.txt')],
    ['a path inside the ascmhl folder', entry('ascmhl/x.mhl')],
  ];

  it('is undefined for a good entry, odd names and the edges of the time range included', () => {
    const good = [
      entry('A/a b&c.txt'),
      entry('Ünï/名前.mp4', HASH_B.toUpperCase(), 0),
      entry('first.txt', HASH_A, 6, -62_167_219_200_000),
      entry('last.txt', HASH_A, 6, Date.UTC(9999, 11, 31, 23, 59, 59, 999)),
    ];
    expect(good.map(entryProblem)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it.each(REFUSED)('says why for %s', (_what, bad) => {
    expect(entryProblem(bad)).toEqual(expect.stringMatching(/\S/));
  });

  it('names the size, the hash and the time in its message', () => {
    const messages = [entry('a.txt', HASH_A, -1), entry('a.txt', 'abc'), entry('a.txt', HASH_A, 6, Date.UTC(10_000, 0, 1))].map(entryProblem);
    expect(messages).toEqual([expect.stringContaining('size'), expect.stringContaining('xxh128'), expect.stringContaining('time')]);
  });

  it('gives the path problem for a path the writer refuses', () => {
    expect(entryProblem(entry('a/../b.txt'))).toBe(pathProblem('a/../b.txt'));
  });

  it('agrees with appendGeneration: every entry it refuses is one the writer throws for, and every entry it passes is written', async () => {
    const mismatches: string[] = [];
    for (const [what, candidate] of [...REFUSED, ['a good entry', entry('ok.txt')] as const]) {
      const threw = await appendGeneration(root, [candidate], CREATOR, { now: () => T1 }).then(
        () => false,
        () => true,
      );
      if ((entryProblem(candidate) !== undefined) !== threw) mismatches.push(what);
    }
    expect(mismatches).toEqual([]);
  });
});

describe('c4Of', () => {
  // Values from the reference tool's own hasher (ascmhl 1.2, `ascmhl.hasher.C4.hash_data`).
  it('is the C4 ID of empty data', () => {
    expect(c4Of(new Uint8Array())).toBe(
      'c459dsjfscH38cYeXXYogktxf4Cd9ibshE3BHUo6a58hBXmRQdZrAkZzsWcbWtDg5oQstpDuni4Hirj75GEmTc1sFT',
    );
  });

  it('is the C4 ID of a short text', () => {
    expect(c4Of('hello\n')).toBe(
      'c45dkQrAqUiR8WzPGgn6fAGji3VAVeAE7cKVG4G53ou9dTk4Nzb9vFYEwzy9jq5ZKQKM64DMpPpVbYe2bMsZP2yYKi',
    );
  });

  it('is 90 characters', () => {
    expect(c4Of('The quick brown fox jumps over the lazy dog')).toHaveLength(90);
  });
});

describe('the vendored schema', () => {
  it('rejects a generation the writer would get wrong, so the checks above can fail', async () => {
    const bad = path.join(dir, 'bad.mhl');
    await writeFile(bad, '<hashlist xmlns="urn:ASC:MHL:v2.0" version="2.0"><hashes/></hashlist>');
    expect((await xsdErrors(bad, 'generation')).length).toBeGreaterThan(0);
  });

  it('accepts the example generation shipped with the schema', async () => {
    const example = path.join(FIXTURES, '0001_TEST01_2019-10-11_155603.mhl');
    expect(await xsdErrors(example, 'generation')).toEqual([]);
  });
});

// The reference tool is the normative check. The package (pip `ascmhl`, pinned in scripts/preflight-linux.mjs)
// has `ascmhl create`/`diff`/`info`/`flatten`; its `verify` command is on the `ascmhl-debug` entry point.
const referenceTool = await commandExists('ascmhl-debug');

describe.skipIf(!referenceTool)('the reference ascmhl tool', { timeout: 30_000 }, () => {
  const verify = () => run('ascmhl-debug', ['verify', root], { allowNonZero: true, timeoutMs: 60_000 });

  async function put(relpath: string, content: string, mtime: number): Promise<AscMhlEntry> {
    const file = path.join(root, ...relpath.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
    await utimes(file, mtime / 1000, mtime / 1000);
    const { xxh128 } = await hashFile(file);
    return { relpath, size: (await stat(file)).size, mtime, xxh128 };
  }

  it('verifies the tree after one generation', async () => {
    const files = [await put('A/a.txt', 'alpha\n', MTIME), await put('b.txt', 'bravo\n', MTIME)];
    await appendGeneration(root, files, CREATOR, { now: () => T1 });
    expect((await verify()).code).toBe(0);
  });

  it('verifies the tree after two generations', async () => {
    await appendGeneration(root, [await put('a.txt', 'alpha\n', MTIME)], CREATOR, { now: () => T1 });
    await appendGeneration(root, [await put('B/b.txt', 'bravo\n', MTIME)], CREATOR, { now: () => T2 });
    expect((await verify()).code).toBe(0);
  });

  it('verifies the tree after three generations', async () => {
    await appendGeneration(root, [await put('a.txt', 'alpha\n', MTIME)], CREATOR, { now: () => T1 });
    await appendGeneration(root, [await put('B/b.txt', 'bravo\n', MTIME)], CREATOR, { now: () => T2 });
    await appendGeneration(root, [await put('B/C/c.txt', 'charlie\n', MTIME)], CREATOR, { now: () => T3 });
    expect((await verify()).code).toBe(0);
  });

  it('verifies a tree with names that need XML escaping and non-ASCII names', async () => {
    // A Windows file system refuses < and > in a name: there the name holds the TEXT of the entities instead (an & that must come back as an &).
    const markup = process.platform === 'win32' ? 'A&B/&lt;c&gt;.txt' : 'A&B/<c>.txt';
    const files = [await put(markup, 'x\n', MTIME), await put('Café/日本.txt', 'y\n', MTIME)];
    await appendGeneration(root, files, CREATOR, { now: () => T1 });
    expect((await verify()).code).toBe(0);
  });

  it('verifies a file whose hash AIM computed over an empty file', async () => {
    await appendGeneration(root, [await put('empty.bin', '', MTIME)], CREATOR, { now: () => T1 });
    expect((await verify()).code).toBe(0);
  });

  it('verifies a tree that holds a file the caller told it to ignore', async () => {
    const files = [await put('a.txt', 'alpha\n', MTIME)];
    await put('.aim-manifest.xxh128', 'not hashed\n', MTIME);
    await appendGeneration(root, files, CREATOR, { now: () => T1, ignore: ['.aim-manifest.xxh128'] });
    expect((await verify()).code).toBe(0);
  });

  it('fails when a recorded file changes, so the passes above mean something', async () => {
    await appendGeneration(root, [await put('a.txt', 'alpha\n', MTIME)], CREATOR, { now: () => T1 });
    await writeFile(path.join(root, 'a.txt'), 'ALPHA\n');
    expect((await verify()).code).not.toBe(0);
  });

  it('fails when a file is on disk that no generation lists', async () => {
    await appendGeneration(root, [await put('a.txt', 'alpha\n', MTIME)], CREATOR, { now: () => T1 });
    await put('unlisted.txt', 'x\n', MTIME);
    expect((await verify()).code).not.toBe(0);
  });

  it('accepts what the reference tool itself then adds on top of the chain', async () => {
    await appendGeneration(root, [await put('a.txt', 'alpha\n', MTIME)], CREATOR, { now: () => T1 });
    await put('b.txt', 'bravo\n', MTIME);
    const created = await run('ascmhl', ['create', '-h', 'xxh128', root], { allowNonZero: true, timeoutMs: 60_000 });
    expect(created.code).toBe(0);
  });

  it('verifies a file whose last-modified time has milliseconds, as stat.mtimeMs gives', async () => {
    const file = path.join(root, 'ms.txt');
    await writeFile(file, 'millis\n');
    await utimes(file, (MTIME + 250) / 1000, (MTIME + 250) / 1000);
    const { xxh128 } = await hashFile(file);
    const info = await stat(file);
    const made = await appendGeneration(
      root,
      [{ relpath: 'ms.txt', size: info.size, mtime: info.mtimeMs, xxh128 }],
      CREATOR,
      { now: () => T1 },
    );
    const written = await text(path.join(root, made.file));
    expect([/lastmodificationdate="[^"]*:\d\d\.\d{3}\+00:00"/.test(written), (await verify()).code]).toEqual([true, 0]);
  });

  it('verifies a generation appended after one the reference tool created', async () => {
    await put('a.txt', 'alpha\n', MTIME);
    const created = await run('ascmhl', ['create', '-h', 'xxh128', root], { allowNonZero: true, timeoutMs: 60_000 });
    const second = await appendGeneration(root, [await put('b.txt', 'bravo\n', MTIME)], CREATOR, { now: () => T2 });
    expect([created.code, second.number, (await verify()).code]).toEqual([0, 2, 0]);
  });

  it('validates every generation against the XSD with the reference tool too', async () => {
    const made = await appendGeneration(root, [await put('a.txt', 'alpha\n', MTIME)], CREATOR, { now: () => T1 });
    const xsd = path.join(FIXTURES, GEN_XSD);
    const checked = await run('ascmhl-debug', ['xsd-schema-check', path.join(root, made.file), '--xsd_file', xsd], {
      allowNonZero: true,
      timeoutMs: 60_000,
    });
    expect(checked.code).toBe(0);
  });
});
