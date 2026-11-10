import { existsSync } from 'node:fs';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { isWorkDirCaseInsensitive } from './transforms/paths.ts';

/**
 * What the worker's start-up recovery does about the work dir, through a real worker: it must sweep the exiftool alias folders a killed
 * worker left behind (C4-05) and probe once whether the work dir ignores case (R786). A start-up that stopped calling either fails here.
 */

let worker: TestWorker | undefined;

afterEach(async () => {
  await worker?.stop();
  worker = undefined;
});

describe('start-up recovery of the work dir', () => {
  it('removes the alias folders a killed worker left in the thumbs dir and a job folder of it, and says so', async () => {
    const lines: string[] = [];
    let stale: string[] = [];
    worker = await startWorker({
      log: (line) => lines.push(line),
      prepare: async (fakeDir) => {
        const configDir = path.dirname(fakeDir);
        stale = [path.join(configDir, 'thumbs', '7', '.aim-out-AbC123'), path.join(configDir, 'thumbs', '.aim-tags-XyZ789')];
        await Promise.all(
          stale.map(async (folder) => {
            await mkdir(folder, { recursive: true });
            await writeFile(path.join(folder, 'src.jpg'), 'x');
          }),
        );
      },
    });
    expect(stale.some((folder) => existsSync(folder))).toBe(false);
    expect(lines.some((line) => line.includes('stale exiftool alias folders removed'))).toBe(true);
  }, 20_000);

  it('probes the work dir for case sensitivity once and tells the work-path builder', async () => {
    const lines: string[] = [];
    worker = await startWorker({ log: (line) => lines.push(line) });
    const work = path.join(worker.configDir, 'work');
    // The probe cleans up after itself.
    expect(await readdir(work)).toEqual([]);
    // The mode is what this file system really does, and the probe logs nothing when it works.
    await writeFile(path.join(work, '.Case-Check'), '');
    const actual = existsSync(path.join(work, '.case-check'));
    await rm(path.join(work, '.Case-Check'), { force: true });
    expect(isWorkDirCaseInsensitive()).toBe(actual);
    expect(lines.filter((line) => line.includes('case'))).toEqual([]);
  }, 20_000);
});
