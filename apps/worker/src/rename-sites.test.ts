import fs from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTestContext } from '../test/helpers/context.ts';
import { appendGeneration } from './exporters/ascmhl.ts';
import { manifestExporter } from './exporters/manifest.ts';
import { hashingCopy } from './hash.ts';

// Task 185: every site that renames a finished file into place goes through `renameRetry`. The spy makes the
// first rename Windows-style refused (EPERM) and lets the next through, so a test waits one 20 ms retry at most; the exhausted schedule is driven through the injected `wait` in fsutil.rename.test.ts (R501).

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
  it('ASC MHL writes its generation and chain after one refused rename each', async () => {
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
  it('only fsutil.ts calls fs rename; the rest call renameRetry', async () => {
    const root = import.meta.dirname;
    const offenders: string[] = [];
    const walk = async (d: string): Promise<void> => {
      for (const e of await readdir(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) await walk(full); // NOSONAR S9382: a small tree walked one folder at a time
        else if (/\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) && e.name !== 'fsutil.ts') {
          const text = await readFile(full, 'utf8'); // NOSONAR S9382: one file at a time
          if (/(?:^|[^\w.])(?:fs\.)?(?:promises\.)?rename(?:Sync)?\(/m.test(text)) offenders.push(path.relative(root, full));
        }
      }
    };
    await walk(root);
    expect(offenders).toEqual([]);
  });
});
