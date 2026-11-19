import fs from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTestContext } from '../test/helpers/context.ts';
import { appendGeneration } from './exporters/ascmhl.ts';
import { manifestExporter } from './exporters/manifest.ts';
import { hashingCopy } from './hash.ts';

// `renameRetry` with its waits skipped (R501): the schedule itself is driven through the injected `wait` in fsutil.rename.test.ts.
vi.mock('./fsutil.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./fsutil.ts')>();
  return { ...actual, renameRetry: (src: string, dst: string, deps?: Parameters<typeof actual.renameRetry>[2]) => actual.renameRetry(src, dst, { wait: async () => undefined, ...deps }) };
});

// Task 185: every site that renames a finished file into place goes through `renameRetry`. The spy makes the
// first rename Windows-style refused (EPERM) and lets the next through; the retry's wait is instant (the mock above).

const refused = (code = 'EPERM'): NodeJS.ErrnoException => Object.assign(new Error(`${code}: operation not permitted, rename`), { code });

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-sites-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

/** Fails the first `failures` renames with `code`, then calls through; returns the spy. */
function refuseFirst(failures: number, code = 'EPERM') {
  const real = fs.promises.rename.bind(fs.promises);
  let n = 0;
  return vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
    n += 1;
    if (n <= failures) throw refused(code);
    await real(from, to);
  });
}

describe('hashingCopy places through renameRetry', () => {
  it('place "replace" survives one refused rename and the file lands', async () => {
    await writeFile(path.join(dir, 'src'), 'bytes');
    await writeFile(path.join(dir, 'dst'), 'old');
    const spy = refuseFirst(1);
    await hashingCopy(path.join(dir, 'src'), path.join(dir, 'dst'), { place: 'replace' });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await readFile(path.join(dir, 'dst'), 'utf8')).toBe('bytes');
    expect((await readdir(dir)).sort()).toEqual(['dst', 'src']);
  });

  it('the no-hard-link fallback (reserve, then rename) survives one refused rename', async () => {
    await writeFile(path.join(dir, 'src'), 'bytes');
    vi.spyOn(fs.promises, 'link').mockRejectedValue(refused('EPERM'));
    const spy = refuseFirst(1);
    await hashingCopy(path.join(dir, 'src'), path.join(dir, 'dst'), { place: 'exclusive' });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await readFile(path.join(dir, 'dst'), 'utf8')).toBe('bytes');
  });

  it('a rename failure that is not retried (a full disk) surfaces at once and removes the fallback placeholder', async () => {
    await writeFile(path.join(dir, 'src'), 'bytes');
    vi.spyOn(fs.promises, 'link').mockRejectedValue(refused('EPERM'));
    const spy = refuseFirst(Infinity, 'ENOSPC');
    await expect(hashingCopy(path.join(dir, 'src'), path.join(dir, 'dst'), { place: 'exclusive' })).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await readdir(dir)).not.toContain('dst');
  });

  it('exclusive placement by link keeps its meaning: a taken name is EEXIST at once, no rename and no retry', async () => {
    await writeFile(path.join(dir, 'src'), 'bytes');
    await writeFile(path.join(dir, 'dst'), 'someone else');
    const spy = refuseFirst(0);
    await expect(hashingCopy(path.join(dir, 'src'), path.join(dir, 'dst'), { place: 'exclusive' })).rejects.toMatchObject({ code: 'EEXIST' });
    expect(spy).not.toHaveBeenCalled();
    expect(await readFile(path.join(dir, 'dst'), 'utf8')).toBe('someone else');
  });
});

describe('the exporters rename through renameRetry', () => {
  it('ASC MHL writes its generation and chain after its first rename is refused once', async () => {
    const spy = refuseFirst(1);
    const entry = { relpath: 'a.txt', size: 3, mtime: Date.UTC(2026, 9, 23), xxh128: '99aa06d3014798d86001c324468d497f' };
    await appendGeneration(dir, [entry], { tool: 'AIM', version: '1.18.0', host: 'ingest-01', jobId: 42 }, { now: () => new Date(Date.UTC(2026, 9, 23)) });
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(await readdir(path.join(dir, 'ascmhl'))).toContain('ascmhl_chain.xml');
  });

  it('the manifest exporter replaces its JSON after one refused rename', async () => {
    vi.stubEnv('AIM_ALLOWED_ROOTS', dir);
    const ctx = makeTestContext({ jobId: 12 });
    try {
      const spy = refuseFirst(1);
      const instance = manifestExporter.create('manifest', manifestExporter.config.parse({ root: dir }));
      const file = { path: '/card/A.JPG', relpath: 'DCIM/A.JPG', size: 1, mtime: 1_700_000_000_000, taken_at: '2026-10-23T14:30:12', kind: 'photo' as const, fileRowId: 1 };
      const results: unknown[] = [];
      for await (const r of instance.export([file], ctx)) results.push(r);
      expect(results).toHaveLength(1);
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect((await readdir(dir)).filter((n) => n.endsWith('.json'))).toHaveLength(1);
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('no product code renames a finished file around renameRetry', () => {
  /** Product files that may call a rename themselves: the helper's own home. */
  // config-dir.ts moves a stale instance lock aside in one step (Task 182): not a finished file put into place, and a retried
  // rename there would only widen the takeover's window.
  // The desktop shell has no runtime dependency and cannot import fsutil.ts, so rename-retry.ts is its own renameRetry: the same codes and
  // waits, pinned equal to this file's by apps/desktop/src/rename-retry.test.ts. The shell's settings save goes through it.
  const ALLOWED = new Set(['apps/worker/src/fsutil.ts', 'apps/worker/src/config-dir.ts', 'apps/desktop/src/rename-retry.ts']);
  /** A member call on any identifier (`fsp.rename(`, `fs.promises.renameSync(`) or a bare imported `rename(`. */
  const RENAME_CALL = /(?:\.|(?<![\w$]))rename(?:Sync)?\(/;
  /** An import under another name (`import { rename as mv }`), which `mv(a, b)` would hide from `RENAME_CALL`. */
  const RENAME_ALIAS = /\brename(?:Sync)?\s+as\s+\w+/;
  /** A reference to the file system's rename that is not a call (`const mv = fs.promises.rename;`), which is called by another name later. */
  const RENAME_REFERENCE = /\b(?:fs|fsp|promises)\.(?:promises\.)?rename(?:Sync)?\b(?!\()/;
  const renamesAround = (text: string): boolean => RENAME_CALL.test(text) || RENAME_ALIAS.test(text) || RENAME_REFERENCE.test(text);
  /** A `.ts`/`.tsx` file that is not a unit test (`.test.`) or a component spec (`.cy.`). */
  const isProductSource = (name: string): boolean => /\.tsx?$/.test(name) && !/\.(?:test|cy)\.tsx?$/.test(name);

  it('scans product sources, including names that merely contain "test" or "cy", and skips specs and other files', () => {
    for (const name of ['policy.ts', 'latest.ts', 'a.tsx', 'fsutil.ts']) expect(isProductSource(name)).toBe(true);
    for (const name of ['a.test.ts', 'a.cy.tsx', 'a.test.tsx', 'notes.md', 'roots', 'a.d.mts']) expect(isProductSource(name)).toBe(false);
  });

  it('only the allowed files call rename in apps/*/src and packages/*/src (fsutil.ts, the lock takeover, the shell\'s own retry); the rest call renameRetry', async () => {
    const repo = path.resolve(import.meta.dirname, '..', '..', '..');
    const files: string[] = [];
    for (const group of ['apps', 'packages']) {
      for (const pkg of fs.readdirSync(path.join(repo, group))) {
        const src = path.join(repo, group, pkg, 'src');
        if (!fs.existsSync(src)) continue;
        for (const e of fs.readdirSync(src, { recursive: true, withFileTypes: true })) {
          if (e.isFile() && isProductSource(e.name)) files.push(path.join(e.parentPath, e.name));
        }
      }
    }
    // Read together, not one after the other: several hundred small files.
    const texts = await Promise.all(files.map((file) => readFile(file, 'utf8')));
    const offenders = files
      .map((file) => path.relative(repo, file).split(path.sep).join('/'))
      .filter((rel, i) => !ALLOWED.has(rel) && renamesAround(texts[i] ?? ''));
    expect(files.length).toBeGreaterThan(100);
    expect(offenders).toEqual([]);
  }, 20_000);

  it('the pattern catches a bare call, a member call on an alias and a sync call, and leaves renameRetry alone', () => {
    expect(RENAME_CALL.test('  await rename(a, b);')).toBe(true);
    expect(RENAME_CALL.test('  await fsp.rename(a, b);')).toBe(true);
    expect(RENAME_CALL.test('  fs.promises.rename(a, b);')).toBe(true);
    expect(RENAME_CALL.test('  fs.renameSync(a, b);')).toBe(true);
    expect(RENAME_CALL.test('  await renameRetry(a, b);')).toBe(false);
    expect(RENAME_CALL.test('  const move = deps.rename ?? fs.promises.rename;')).toBe(false);
  });

  it('the other two patterns catch an aliased import and a reference that is not a call, and leave a seam of the caller and renameRetry alone', () => {
    expect(renamesAround("import { rename as mv } from 'node:fs/promises';")).toBe(true);
    expect(renamesAround("import { renameSync as moveFile, rmSync } from 'node:fs';")).toBe(true);
    expect(renamesAround('  const mv = fs.promises.rename;')).toBe(true);
    expect(renamesAround('  const mv = fsp.rename;')).toBe(true);
    expect(renamesAround('  const move = deps.rename ?? opts.rename;')).toBe(false);
    expect(renamesAround("import { renameRetry as retry } from './fsutil.ts';")).toBe(false);
    expect(renamesAround('  await renameRetry(a, b);')).toBe(false);
  });
});
