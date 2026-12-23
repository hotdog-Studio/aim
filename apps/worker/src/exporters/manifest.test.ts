import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EarlierResult, FileResult, MediaFile } from '@aim/core/plugins';
import { AppSettingsSchema } from '@aim/core/settings';
import { defaultImportRoot } from '@aim/core/platform';
import { PluginRegistry } from '../plugins/registry.ts';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { parseManifestCsv } from './manifest-csv.ts';
import { buildManifest } from './manifest-data.ts';
import type { JobManifest } from './manifest-data.ts';
import { manifestExporter } from './manifest.ts';

/** The ways any folder is allowed on this machine: `*`, and, on every system but macOS (where the desktop app does not run), an unset list in desktop mode. */
const ANY_FOLDER_STUBS = [
  () => vi.stubEnv('AIM_ALLOWED_ROOTS', '*'),
  ...(process.platform === 'darwin' ? [] : [() => { vi.stubEnv('AIM_ALLOWED_ROOTS', ''); vi.stubEnv('AIM_DESKTOP', '1'); }]),
];

const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);

const fileOf = (n: number, more: Partial<MediaFile> = {}): MediaFile => ({
  path: `/card/DSC0000${n}.JPG`,
  relpath: `DCIM/100MSDCF/DSC0000${n}.JPG`,
  size: n * 100,
  mtime: MTIME,
  taken_at: '2026-10-23T14:30:12',
  kind: 'photo',
  fileRowId: n,
  ...more,
});
const files: MediaFile[] = [fileOf(1), fileOf(2), fileOf(3)];

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'aim-manifest-'));
  vi.stubEnv('AIM_ALLOWED_ROOTS', root);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const contexts: TestExportContext[] = [];
afterEach(async () => {
  await Promise.all(contexts.splice(0).map((c) => c.cleanup()));
});
const contextOf = (opts: Parameters<typeof makeTestContext>[0] = {}): TestExportContext => {
  const ctx = makeTestContext({ jobId: 12, ...opts });
  contexts.push(ctx);
  return ctx;
};

const instance = (config: Record<string, unknown> = {}) =>
  manifestExporter.create('manifest', manifestExporter.config.parse({ root, ...config }));

async function run(config: Record<string, unknown> = {}, ctx = contextOf(), list: MediaFile[] = files): Promise<FileResult[]> {
  const results: FileResult[] = [];
  for await (const r of instance(config).export(list, ctx)) results.push(r);
  return results;
}

const NAME = '2026-10-23 TEST job-12';
const at = (name: string): string => path.join(root, name);
const namesIn = async (dir = root): Promise<string[]> => (await readdir(dir)).sort();
const jsonOf = async (name = `${NAME}.json`): Promise<JobManifest> => JSON.parse(await readFile(at(name), 'utf8')) as JobManifest;

describe('the manifest exporter: its type', () => {
  it('is a built-in exporter that takes every kind, has a Test, a hint and no local copy', () => {
    expect(manifestExporter).toMatchObject({ pluginKind: 'exporter', typeId: 'manifest', displayName: 'Manifest', supportsTest: true });
    expect(manifestExporter.takes).toEqual(['photo', 'video', 'audio']);
    expect(manifestExporter.producesLocalCopy).toBeUndefined();
    expect(manifestExporter.hint).toBe("Put this instance last in the order so it can list every earlier destination's results");
  });

  it('defaults to JSON, a name from the date, the card and the job, and the import root', () => {
    expect(manifestExporter.config.parse({})).toEqual({ root: defaultImportRoot(process.env), format: 'json', name_template: '{YYYY}-{MM}-{DD} {card} job-{job}' });
  });

  it.each([
    ['an unbalanced token', '{card job-{job}'],
    ['an unknown token', '{nope}'],
    ['an empty name', '  '],
  ])('refuses %s in the name template', (_what, name_template) => {
    expect(manifestExporter.config.safeParse({ name_template }).success).toBe(false);
  });

  it('refuses a format that is none of json, csv and both', () => {
    expect(manifestExporter.config.safeParse({ format: 'xml' }).success).toBe(false);
  });
});

describe('the manifest exporter: JSON', () => {
  it('writes the job manifest to <root>/<name>.json, 2-space indented, and calls every file done at that path', async () => {
    const ctx = contextOf();
    const results = await run({}, ctx);

    expect(results.map((r) => [r.file, r.status, r.location])).toEqual(files.map((f) => [f, 'done', at(`${NAME}.json`)]));
    expect(await namesIn()).toEqual([`${NAME}.json`]);
    const text = await readFile(at(`${NAME}.json`), 'utf8');
    expect(text.startsWith('{\n  "schema_version": 1,\n  "job": {')).toBe(true);
    expect(text.endsWith('}\n')).toBe(true);
    expect(JSON.parse(text)).toEqual(buildManifest(files, ctx));
    expect(JSON.parse(text)).toMatchObject({ job: { id: 12, card: 'TEST' }, files: [{ relpath: files[0]!.relpath, kind: 'photo', hashes: {} }, {}, {}] });
  });

  it('lists what the instances before it reported, per file in the order they ran', async () => {
    const nas: EarlierResult = { exporter_id: 'nas', status: 'done', location: '/nas/a.jpg', verified: true };
    const hook: EarlierResult = { exporter_id: 'hook', status: 'skipped', location: 'https://h/' };
    await run({}, contextOf({ earlierResults: new Map([[1, [nas, hook]]]) }));
    const manifest = await jsonOf();
    expect(manifest.files[0]?.locations).toEqual([nas, hook]);
    expect(manifest.files[1]?.locations).toEqual([]);
  });

  it('gives a derived file its own entry, with its variant and the relpath it derives from', async () => {
    const derived = fileOf(1, { path: '/work/proxy.mp4', variant: 'proxy', derivedFrom: files[0]!.relpath, kind: 'video', fileRowId: 4 });
    const list = [...files, derived];
    const results = await run({}, contextOf(), list);
    expect(results).toHaveLength(4);
    const manifest = await jsonOf();
    expect(manifest.files).toHaveLength(4);
    expect(manifest.files[3]).toMatchObject({ relpath: files[0]!.relpath, variant: 'proxy', derived_from: files[0]!.relpath, kind: 'video' });
    expect(manifest.files[0]?.variant).toBeUndefined();
  });

  it('lists the hashes the files carry', async () => {
    await run({}, contextOf(), [fileOf(1, { checksum: 'a'.repeat(32), sha1: 'b'.repeat(40) })]);
    expect((await jsonOf()).files[0]?.hashes).toEqual({ xxh128: 'a'.repeat(32), sha1: 'b'.repeat(40) });
  });
});

describe('the manifest exporter: CSV', () => {
  it('writes <root>/<name>.csv whose rows read back to the entries of the manifest', async () => {
    const earlier: EarlierResult = { exporter_id: 'nas', status: 'done', location: '/nas/a;b,"c".jpg', verified: true };
    const derived = fileOf(1, { path: '/work/proxy.mp4', variant: 'proxy', derivedFrom: files[0]!.relpath, kind: 'video', fileRowId: 4 });
    const list = [...files, derived];
    const ctx = contextOf({ earlierResults: new Map([[1, [earlier]], [4, [earlier]]]) });
    const results = await run({ format: 'csv' }, ctx, list);

    expect(results.map((r) => [r.status, r.location])).toEqual(list.map(() => ['done', at(`${NAME}.csv`)]));
    expect(await namesIn()).toEqual([`${NAME}.csv`]);
    const parsed = parseManifestCsv(await readFile(at(`${NAME}.csv`), 'utf8'));
    expect(parsed).toEqual({ jobId: 12, files: buildManifest(list, ctx).files });
    expect(parsed?.files[3]).toMatchObject({ variant: 'proxy', derived_from: files[0]!.relpath });
  });

  it('writes both files for "both", and reports the JSON path as the location', async () => {
    const ctx = contextOf();
    const results = await run({ format: 'both' }, ctx);
    expect(await namesIn()).toEqual([`${NAME}.csv`, `${NAME}.json`]);
    expect(results.map((r) => r.location)).toEqual(files.map(() => at(`${NAME}.json`)));
    expect(parseManifestCsv(await readFile(at(`${NAME}.csv`), 'utf8'))?.files).toEqual((await jsonOf()).files);
  });

  it('leaves no .part file behind', async () => {
    await run({ format: 'both' });
    expect((await namesIn()).filter((n) => n.endsWith('.part'))).toEqual([]);
  });
});

describe('the manifest exporter: a second export', () => {
  it.each(['json', 'csv', 'both'] as const)('skips every file whose job the %s manifest already lists, at its path, and leaves the files as they were', async (format) => {
    const ctx = contextOf();
    await run({ format }, ctx);
    const before = await Promise.all((await namesIn()).map(async (n) => [n, await readFile(at(n), 'utf8'), (await stat(at(n))).mtimeMs] as const));

    const again = await run({ format }, ctx);

    const listed = at(format === 'csv' ? `${NAME}.csv` : `${NAME}.json`);
    expect(again.map((r) => [r.status, r.location])).toEqual(files.map(() => ['skipped', listed]));
    const after = await Promise.all((await namesIn()).map(async (n) => [n, await readFile(at(n), 'utf8'), (await stat(at(n))).mtimeMs] as const));
    expect(after).toEqual(before);
  });

  it('goes by the file on disk, so a new instance after a restart skips too', async () => {
    await run();
    const again = await run({}, contextOf());
    expect(again.map((r) => r.status)).toEqual(['skipped', 'skipped', 'skipped']);
  });

  it('writes a file the manifest does not list, keeps the entries it has, and skips the listed', async () => {
    await run({ format: 'both' }, contextOf(), files.slice(0, 2));
    const results = await run({ format: 'both' }, contextOf({ earlierResults: new Map([[3, [{ exporter_id: 'nas', status: 'done' }]]]) }), files);

    expect(results.map((r) => r.status)).toEqual(['skipped', 'skipped', 'done']);
    const manifest = await jsonOf();
    expect(manifest.files.map((f) => f.relpath)).toEqual(files.map((f) => f.relpath));
    expect(manifest.files[2]?.locations).toEqual([{ exporter_id: 'nas', status: 'done' }]);
    expect(manifest.job.idempotency_key).toBe(buildManifest(files, contextOf({ jobId: 12 })).job.idempotency_key);
    expect(parseManifestCsv(await readFile(at(`${NAME}.csv`), 'utf8'))?.files).toEqual(manifest.files);
  });

  it("refreshes a listed entry's locations from this call's earlier results and keeps the rest of it, still skipping the file", async () => {
    const first = fileOf(1, { checksum: 'a'.repeat(32) });
    await run({ format: 'both' }, contextOf(), [first, files[1]!]);
    const nas: EarlierResult = { exporter_id: 'nas', status: 'done', location: '/nas/DSC00001.JPG', verified: true };
    // This time the file carries no checksum and a destination has reported: the entry's own hashes stay, its locations are the new ones.
    const results = await run({ format: 'both' }, contextOf({ earlierResults: new Map([[1, [nas]]]) }), [files[0]!, files[1]!]);

    expect(results.map((r) => [r.status, r.location])).toEqual([['skipped', at(`${NAME}.json`)], ['skipped', at(`${NAME}.json`)]]);
    const manifest = await jsonOf();
    expect(manifest.files.map((f) => f.locations)).toEqual([[nas], []]);
    expect(manifest.files[0]?.hashes).toEqual({ xxh128: 'a'.repeat(32) });
    // Both formats carry it: the CSV reads back to the same entries.
    expect(parseManifestCsv(await readFile(at(`${NAME}.csv`), 'utf8'))?.files).toEqual(manifest.files);
  });

  it("keeps a listed entry's locations when this call knows of none, and rewrites nothing when they are the same", async () => {
    const nas: EarlierResult = { exporter_id: 'nas', status: 'done', location: '/nas/DSC00001.JPG' };
    const earlier = new Map([[1, [nas]]]);
    await run({}, contextOf({ earlierResults: earlier }), files);
    // "Rewrites nothing" is the bytes and the file itself staying as they were: a clock tick or a same-content rewrite is the weak proof.
    const before = { bytes: await readFile(at(`${NAME}.json`), 'utf8'), ino: (await stat(at(`${NAME}.json`))).ino };
    await run({}, contextOf({ earlierResults: earlier }), files);
    expect(await readFile(at(`${NAME}.json`), 'utf8')).toBe(before.bytes);
    // The inode half is conditional: some filesystems (Windows ones) report 0 for it; the bytes check runs everywhere.
    if (before.ino > 0) expect((await stat(at(`${NAME}.json`))).ino).toBe(before.ino);
    await run({}, contextOf(), files);
    expect((await jsonOf()).files[0]?.locations).toEqual([nas]);
    expect(await readFile(at(`${NAME}.json`), 'utf8')).toBe(before.bytes);
    if (before.ino > 0) expect((await stat(at(`${NAME}.json`))).ino).toBe(before.ino);
  });

  it('keeps a listed entry that this call no longer carries', async () => {
    await run({}, contextOf(), files);
    const results = await run({}, contextOf(), [fileOf(4)]);
    expect(results.map((r) => r.status)).toEqual(['done']);
    expect((await jsonOf()).files.map((f) => f.relpath)).toEqual([...files, fileOf(4)].map((f) => f.relpath));
  });

  it('lists a derived variant apart from its source: the source listed does not skip the variant', async () => {
    await run({}, contextOf(), files);
    const derived = fileOf(1, { path: '/work/proxy.mp4', variant: 'proxy', derivedFrom: files[0]!.relpath, kind: 'video', fileRowId: 4 });
    const results = await run({}, contextOf(), [files[0]!, derived]);
    expect(results.map((r) => r.status)).toEqual(['skipped', 'done']);
  });

  it('writes the other format when only one of "both" is on disk, and still skips the listed files', async () => {
    await run({ format: 'both' });
    await rm(at(`${NAME}.csv`));
    const results = await run({ format: 'both' });
    expect(results.map((r) => r.status)).toEqual(['skipped', 'skipped', 'skipped']);
    expect(await namesIn()).toEqual([`${NAME}.csv`, `${NAME}.json`]);
  });

  it('replaces a manifest of another job at the same path, whatever it lists', async () => {
    const config = { name_template: 'jobs' };
    await run(config, contextOf({ jobId: 7 }));
    const results = await run(config, contextOf({ jobId: 8 }));
    expect(results.map((r) => r.status)).toEqual(['done', 'done', 'done']);
    expect((await jsonOf('jobs.json')).job.id).toBe(8);
  });

  it('overwrites a file at its path that is no manifest', async () => {
    await writeFile(at(`${NAME}.json`), 'not json');
    expect((await run()).map((r) => r.status)).toEqual(['done', 'done', 'done']);
    expect((await jsonOf()).job.id).toBe(12);
  });
});

describe('the manifest exporter: the name', () => {
  it('renders the template with the first file, the job and the card, and appends the extension', async () => {
    await run({ name_template: '{card}-{job}-{filename}' });
    expect(await namesIn()).toEqual(['TEST-12-DSC00001.JPG.json']);
  });

  it('falls back to the modification time for a first file with no capture date', async () => {
    await run({}, contextOf(), [fileOf(1, { taken_at: undefined })]);
    expect(await namesIn()).toEqual([`${NAME}.json`]);
  });

  it('makes each segment safe: no separator, no ".." and nothing outside the root', async () => {
    await run({ name_template: '../{filename}/..:/../{card}' });
    const entries = await readdir(root, { recursive: true });
    const nested = ['_', 'DSC00001.JPG', '_', '_', 'TEST.json'];
    const expected = nested.map((_, i) => path.join(...nested.slice(0, i + 1)));
    expect(entries.toSorted()).toEqual(expected.toSorted());
  });

  it('creates the folders a name with a slash needs', async () => {
    await run({ name_template: '{YYYY}/{MM}/{card}' });
    expect(await namesIn(path.join(root, '2026', '10'))).toEqual(['TEST.json']);
  });
});

describe('the manifest exporter: the root', () => {
  it('fails every file, writing nothing, for a root outside AIM_ALLOWED_ROOTS', async () => {
    const outside = await mkdtemp(path.join(tmpdir(), 'aim-outside-'));
    try {
      const results = await run({ root: outside });
      expect(results.map((r) => [r.status, r.error])).toEqual(files.map(() => ['failed', 'Must be under AIM_ALLOWED_ROOTS']));
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('fails every file for a root that does not exist, and does not create it', async () => {
    const missing = path.join(root, 'nope');
    const results = await run({ root: missing });
    expect(results.map((r) => [r.status, r.error])).toEqual(files.map(() => ['failed', `Root does not exist: ${missing}`]));
    expect(await namesIn()).toEqual([]);
  });

  it('fails every file for a root that is a file', async () => {
    const file = at('a-file');
    await writeFile(file, 'x');
    expect((await run({ root: file })).map((r) => r.error)).toEqual(files.map(() => `Root is not a directory: ${file}`));
  });

  it('fails every file with the reason when the manifest cannot be written', async () => {
    await mkdir(at(`${NAME}.json`));
    const results = await run();
    expect(results.map((r) => r.status)).toEqual(['failed', 'failed', 'failed']);
    expect(results[0]?.error).toBeTruthy();
    expect(await namesIn()).toEqual([`${NAME}.json`]);
  });

  it('has validate() answer the same problem', async () => {
    expect(await instance().validate()).toEqual([]);
    expect(await instance({ root: path.join(root, 'nope') }).validate()).toEqual([`Root does not exist: ${path.join(root, 'nope')}`]);
    expect(await instance({ root: path.dirname(root) }).validate()).toEqual(['Must be under AIM_ALLOWED_ROOTS']);
  });

  it('refuses a root that is not an absolute path', async () => {
    expect(await instance({ root: 'relative/dir' }).validate()).toEqual(['Must be an absolute path']);
  });

  it('refuses the config folder and anything inside it when any folder is allowed, as an allowed folder it is not', async () => {
    const configDir = path.join(root, 'cfg');
    await mkdir(path.join(configDir, 'scripts'), { recursive: true });
    vi.stubEnv('AIM_CONFIG_DIR', configDir);
    for (const stub of ANY_FOLDER_STUBS) {
      stub();
      expect(await instance({ root: configDir }).validate()).toEqual(['Must be under AIM_ALLOWED_ROOTS']);
      expect(await instance({ root: path.join(configDir, 'scripts') }).validate()).toEqual(['Must be under AIM_ALLOWED_ROOTS']);
      expect((await run({ root: configDir })).map((r) => [r.status, r.error])).toEqual(files.map(() => ['failed', 'Must be under AIM_ALLOWED_ROOTS']));
      expect(await readdir(configDir)).toEqual(['scripts']);
      expect(await instance({ root }).validate()).toEqual([]);
    }
  });

  it('takes a root anywhere when any folder is allowed ("*", or unset in desktop mode), a relative one still refused', async () => {
    const outside = await mkdtemp(path.join(tmpdir(), 'aim-outside-'));
    try {
      for (const stub of ANY_FOLDER_STUBS) {
        stub();
        expect(await instance({ root: outside }).validate()).toEqual([]);
        expect((await run({ root: outside })).map((r) => r.status)).not.toContain('failed');
        expect(await readdir(outside)).toEqual([`${NAME}.json`]);
        expect(await instance({ root: 'relative/dir' }).validate()).toEqual(['Must be an absolute path']);
      }
      // "*" beside an entry is the entry alone.
      vi.stubEnv('AIM_DESKTOP', undefined);
      vi.stubEnv('AIM_ALLOWED_ROOTS', `*${path.delimiter}${root}`);
      expect(await instance({ root: outside }).validate()).toEqual(['Must be under AIM_ALLOWED_ROOTS']);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe('the manifest exporter: the save-time check', () => {
  const settings = AppSettingsSchema.parse({});
  const registry = new PluginRegistry();
  registry.register(manifestExporter, true);

  it('accepts a root under AIM_ALLOWED_ROOTS, one that does not exist yet included', async () => {
    expect(await registry.validateInstanceConfig('exporter', 'manifest', { root }, settings)).toEqual([]);
    expect(await registry.validateInstanceConfig('exporter', 'manifest', { root: path.join(root, 'later') }, settings)).toEqual([]);
  });

  it('puts a root outside it, or a relative one, on the root field', async () => {
    const problem = { path: 'root', message: 'Must be under AIM_ALLOWED_ROOTS' };
    expect(await registry.validateInstanceConfig('exporter', 'manifest', { root: path.dirname(root) }, settings)).toEqual([problem]);
    expect(await registry.validateInstanceConfig('exporter', 'manifest', { root: 'rel' }, settings)).toEqual([{ path: 'root', message: 'Must be an absolute path' }]);
  });

  it('puts a bad name template on the name_template field, from the schema', async () => {
    expect(await registry.validateInstanceConfig('exporter', 'manifest', { root, name_template: '{nope}' }, settings)).toEqual([
      expect.objectContaining({ path: 'name_template' }),
    ]);
  });
});

describe('the manifest exporter: progress, cancel and nothing to do', () => {
  it('reports each landed file once, just before its result, with its size and relpath', async () => {
    const ctx = contextOf();
    await run({}, ctx);
    expect(ctx.progressCalls).toEqual(files.map((f) => [f.size, f.relpath]));
  });

  it('writes nothing and yields nothing when the job is already cancelled', async () => {
    const ctx = contextOf();
    ctx.cancel();
    expect(await run({}, ctx)).toEqual([]);
    expect(await namesIn()).toEqual([]);
  });

  it('writes nothing for no files', async () => {
    expect(await run({}, contextOf(), [])).toEqual([]);
    expect(await namesIn()).toEqual([]);
  });
});

describe('the manifest exporter: the Test button', () => {
  const test = (config: Record<string, unknown> = {}) => instance(config).test!();

  it('writes a probe file, removes it, and says the root is writable', async () => {
    const result = await test();
    expect(result.ok).toBe(true);
    expect(result.message).toContain('writable');
    expect(await namesIn()).toEqual([]);
  });

  it('fails for a root that is missing, one that is a file, and one outside AIM_ALLOWED_ROOTS', async () => {
    const file = at('a-file');
    await writeFile(file, 'x');
    expect(await test({ root: path.join(root, 'nope') })).toEqual({ ok: false, message: `Root does not exist: ${path.join(root, 'nope')}` });
    expect(await test({ root: file })).toEqual({ ok: false, message: `Root is not a directory: ${file}` });
    expect(await test({ root: path.dirname(root) })).toEqual({ ok: false, message: 'Must be under AIM_ALLOWED_ROOTS' });
  });
});
