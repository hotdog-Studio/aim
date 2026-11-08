import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeTestContext } from '../../test/helpers/context.ts';
import type { TestExportContext } from '../../test/helpers/context.ts';
import { writeProofs } from './folder-ascmhl.ts';
import type { ProofFile } from './folder-ascmhl.ts';

describe('writeProofs reads the files through a bounded pool (135)', () => {
  let root: string;
  let ctx: TestExportContext | undefined;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'aim-mhl-'));
  });

  afterEach(async () => {
    await ctx?.cleanup();
    ctx = undefined;
    await rm(root, { recursive: true, force: true });
  });

  /** `count` small files under `root`, named in an order that is not their sort order. */
  async function proofs(count: number): Promise<ProofFile[]> {
    await mkdir(path.join(root, 'tree'), { recursive: true });
    const files: ProofFile[] = [];
    for (let i = count; i >= 1; i--) {
      const dest = path.join(root, 'tree', `A${String(i).padStart(3, '0')}.TXT`);
      await writeFile(dest, `file ${i}`);
      files.push({ name: `DCIM/A${i}.TXT`, dest, root: path.join(root, 'tree') });
    }
    return files;
  }

  it('lists every file of the generation, however many are read at once, and names each in the job’s current file as it starts', async () => {
    ctx = makeTestContext();
    const files = await proofs(11);
    await writeProofs(ctx, files, []);
    const generations = await readdir(path.join(root, 'tree', 'ascmhl'));
    const xml = await readFile(path.join(root, 'tree', 'ascmhl', generations.find((g) => g.endsWith('.mhl'))!), 'utf8');
    expect(files.every((f) => xml.includes(path.basename(f.dest)))).toBe(true);
    expect(ctx.progressCalls.map(([, file]) => file).sort()).toEqual(files.map((f) => `ASC MHL: ${f.name}`).sort());
  });

  it('starts no further file once the job is cancelled: the fifth start cancels it, so the sixth to the eleventh are never read', async () => {
    ctx = makeTestContext({ cancelAfter: 5 });
    const files = await proofs(11);
    await writeProofs(ctx, files, []);
    expect(ctx.progressCalls).toHaveLength(5);
    // A cancelled job writes no generation.
    await expect(readdir(path.join(root, 'tree', 'ascmhl'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
