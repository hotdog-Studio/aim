import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { wallClockToIso } from '@aim/core/layout';
import type { FileResult, MediaFile } from '@aim/core/plugins';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { immichHandlers, immichState } from '../../test/msw/immich.ts';
import type { ImmichState } from '../../test/msw/immich.ts';
import { serveHandlers } from '../../test/msw/serve.ts';
import type { ServedHandlers } from '../../test/msw/serve.ts';
import { commandExists } from '../sys.ts';
import { ImmichConfigSchema } from './immich.ts';
import type { ImmichConfig } from './immich.ts';
import { immichCliExporter } from './immich-cli.ts';

// The Immich (CLI) exporter against the REAL `immich` CLI (SC-04, Task 171): the unit tests (immich-cli.test.ts) pin the exporter to
// hand-written output laid out "as 3.3.5 prints it"; this runs the release the image ships (@immich/cli, the Dockerfile's
// IMMICH_CLI_VERSION) as a child process against test/msw/immich.ts served from a loopback listener, so the CLI's real `-j` output, its
// exit codes and its requests (bulk check, upload, album) are what the exporter parses. It runs in the real-tool lane
// (scripts/lane-suites.mjs; scripts/assert-lane-tools.mjs fails the lane when `immich` is missing) and skips without the CLI elsewhere.
// The CLI ships inside AIM (a dependency of the worker, D74), so `immich` resolves on every machine that has the workspace installed, Windows
// included: the exporter starts the bundled copy with AIM's own Node on its entry file.
const HAS_IMMICH = await commandExists('immich');

const KEY = 'lane-key';
const TAKEN = { year: 2026, month: 10, day: 23, hour: 14, minute: 30, second: 12 };
const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);
const NAMES = ['DSC00001.JPG', 'DSC00002.JPG', 'DSC00003.JPG'];
const ALBUM = '2026-10-23 CLI';

describe.skipIf(!HAS_IMMICH)('the Immich (CLI) exporter against the real immich CLI', { timeout: 60_000 }, () => {
  let dir: string;
  let state: ImmichState;
  let served: ServedHandlers;
  let ctx: TestExportContext;
  let files: MediaFile[];

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'aim-immich-cli-lane-'));
    files = [];
    for (const [i, name] of NAMES.entries()) {
      const relpath = `DCIM/100MSDCF/${name}`;
      const file = path.join(dir, ...relpath.split('/'));
      await mkdir(path.dirname(file), { recursive: true });
      // Distinct bytes per file: Immich keys an asset by the checksum of its bytes.
      await writeFile(file, Buffer.alloc(100 + i, i + 1));
      await utimes(file, MTIME / 1000, MTIME / 1000);
      files.push({ path: file, relpath, size: 100 + i, mtime: MTIME, kind: 'photo', fileRowId: i + 1, taken: TAKEN, taken_at: wallClockToIso(TAKEN) });
    }
  });

  beforeEach(async () => {
    state = immichState({ apiKey: KEY });
    served = await serveHandlers(immichHandlers(state));
    ctx = makeTestContext();
  });

  afterEach(async () => {
    await Promise.all([served.close(), ctx.cleanup()]);
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const config = (over: Partial<ImmichConfig> = {}): ImmichConfig =>
    ImmichConfigSchema.parse({ url: served.url, api_key: KEY, album_template: '{date} CLI', ...over });

  async function exportAll(over: Partial<ImmichConfig> = {}): Promise<FileResult[]> {
    const results: FileResult[] = [];
    for await (const r of immichCliExporter.create('lane', config(over)).export(files, ctx)) results.push(r);
    return results;
  }

  it('uploads a card: every file done at the server asset it became, in the day album, nothing deleted or unanswered', async () => {
    const results = await exportAll();

    expect(results.map((r) => [r.file.relpath, r.status])).toEqual(files.map((f) => [f.relpath, 'done']));
    expect(state.uploads.map((u) => u.filename).sort((a, b) => a!.localeCompare(b!))).toEqual(NAMES);
    // The location is the id the server gave the file's bytes.
    expect(results.map((r) => r.location).sort((a, b) => a!.localeCompare(b!))).toEqual([...state.assets.values()].sort((a, b) => a.localeCompare(b)));
    expect(state.albums.get(ALBUM)?.assetIds.toSorted((a, b) => a.localeCompare(b))).toEqual([...state.assets.values()].sort((a, b) => a.localeCompare(b)));
    expect(state.violations).toEqual([]);
    expect(served.unhandled).toEqual([]);
  });

  it('finds the same bytes already on the server by checksum, uploads nothing and reports each file skipped at its asset', async () => {
    const first = await exportAll();
    const again = await exportAll();

    expect(again.map((r) => [r.file.relpath, r.status, r.location])).toEqual(first.map((r) => [r.file.relpath, 'skipped', r.location]));
    expect(state.uploads).toHaveLength(NAMES.length);
    expect(state.violations).toEqual([]);
  });

  it('fails every file with the server’s answer when the API key is wrong, and uploads nothing', async () => {
    const results = await exportAll({ api_key: 'not-the-key' });

    expect(results.map((r) => r.status)).toEqual(['failed', 'failed', 'failed']);
    expect(results.every((r) => /401|Invalid API key/.test(r.error ?? ''))).toBe(true);
    expect(state.uploads).toEqual([]);
  });

  it('reaches the server with `immich server-info` (the settings Test button)', async () => {
    const tested = await immichCliExporter.create('lane', config()).test!();

    expect(tested.ok, tested.message).toBe(true);
    expect(served.unhandled).toEqual([]);
  });
});
