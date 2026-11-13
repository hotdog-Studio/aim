import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FileResult, MediaFile } from '@aim/core/plugins';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { FolderConfigSchema, folderExporter } from './folder.ts';

/**
 * Review focus 4 of Sprint 18 (Task 183): a card file whose name is a Windows reserved name or ends in a dot or a space
 * imports under a legal name through the Folder exporter, on every platform.
 *
 * Windows cannot create a file named `AUX.JPG` or `IMG. ` on disk, so the card file here has a legal name on disk
 * (`real-1.bin`) and the reserved name only in `relpath`, which is the value the layout renders the destination name
 * from (`filename` is the basename of the relpath). The assertion is on the destination name.
 */
const MTIME = Date.UTC(2026, 9, 23, 14, 30, 12);
const TAKEN = { year: 2026, month: 10, day: 23, hour: 14, minute: 30, second: 12 };

let dir: string;
let card: string;
let root: string;
let nextRowId = 1;
const contexts: TestExportContext[] = [];

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-reserved-'));
  card = path.join(dir, 'card');
  root = path.join(dir, 'import');
});

afterEach(async () => {
  await Promise.all(contexts.splice(0).map((c) => c.cleanup()));
  await rm(dir, { recursive: true, force: true });
});

/** A card file that is readable under a legal on-disk name and described under `relpath`. */
async function cardFile(relpath: string, content: string): Promise<MediaFile> {
  const file = path.join(card, `real-${nextRowId}.bin`);
  await mkdir(card, { recursive: true });
  await writeFile(file, content);
  await utimes(file, MTIME / 1000, MTIME / 1000);
  return { path: file, relpath, size: Buffer.byteLength(content), mtime: MTIME, taken: TAKEN, kind: 'photo', fileRowId: nextRowId++ };
}

async function runExport(config: Record<string, unknown>, files: MediaFile[]): Promise<FileResult[]> {
  const ctx = makeTestContext();
  contexts.push(ctx);
  const results: FileResult[] = [];
  for await (const r of folderExporter.create('nas', FolderConfigSchema.parse({ root, ...config })).export(files, ctx)) results.push(r);
  return results;
}

const dated = (...names: string[]) => path.join(root, '2026', '2026-10-23', ...names);

describe('a card file with a reserved or trailing-dot name imports under a legal one', () => {
  it('writes AUX.JPG as _AUX.JPG and `IMG. ` as IMG, with their own bytes', async () => {
    const aux = await cardFile('DCIM/100MSDCF/AUX.JPG', 'aux bytes');
    const dot = await cardFile('DCIM/100MSDCF/IMG. ', 'dot bytes');
    const results = await runExport({}, [aux, dot]);
    expect(results.map((r) => r.status)).toEqual(['done', 'done']);
    expect(results[0]).toMatchObject({ location: dated('_AUX.JPG'), verified: true });
    expect(results[1]).toMatchObject({ location: dated('IMG'), verified: true });
    expect((await readdir(dated())).toSorted()).toEqual(['IMG', '_AUX.JPG']);
    expect(await readFile(dated('_AUX.JPG'), 'utf8')).toBe('aux bytes');
    expect(await readFile(dated('IMG'), 'utf8')).toBe('dot bytes');
  });

  it('prefixes a name that only becomes reserved once its trailing dot is stripped, any case, with a long extension', async () => {
    const files = [
      await cardFile('DCIM/CON.', 'one'),
      await cardFile('DCIM/nul.tar.gz', 'two'),
      await cardFile('DCIM/Com1.txt', 'three'),
    ];
    const results = await runExport({}, files);
    expect(results.map((r) => r.status)).toEqual(['done', 'done', 'done']);
    expect((await readdir(dated())).toSorted()).toEqual(['_CON', '_Com1.txt', '_nul.tar.gz']);
  });

  it('prefixes a reserved folder of the card tree and keeps the file inside the root', async () => {
    const file = await cardFile('PRN/LPT1/DSC00001.JPG', 'tree');
    const [result] = await runExport({ preset: 'card_mirror', folder_template: '{card_path}', filename_template: '{filename}' }, [file]);
    expect(result).toMatchObject({ status: 'done', location: path.join(root, '_PRN', '_LPT1', 'DSC00001.JPG') });
  });
});
