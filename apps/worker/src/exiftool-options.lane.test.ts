import { existsSync, readlinkSync, realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ExifTool } from 'exiftool-vendored';
import { exiftoolPath } from 'exiftool-vendored';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TINY_JPEG } from '../../../test/helpers/media.ts';
import { endExiftool, getExiftool, readDates, setExiftoolDesktop, setExiftoolSetup } from './dates.ts';
import { prepareExiftool } from './exiftool-options.ts';
import type { ExiftoolSetup } from './exiftool-options.ts';
import { createToolResolver } from './tools.ts';
import type { ResolvedTool } from './tools.ts';

/**
 * ExifTool on the Perl the Linux app ships, against the real fetched set. The lane keeps the fetched tools in `<TOOLS_DIR>/linux-<arch>` of its image (and the second
 * pass names the same folder in AIM_BUNDLED_TOOLS_DIR); a machine with no such folder, the unit run, skips this whole file. On Windows the app's ExifTool is a program of
 * its own and no Perl is fetched, so it skips there too (scripts/lane-suites.mjs lists that reason); on Linux a missing set is a red lane, because nothing may skip there.
 * The case that proves the point: PATH holds a `perl` that fails and writes a note when it runs, and the date still reads, through the shipped Perl's own process.
 */
const { TOOLS_DIR } = (await import(new URL('../../../scripts/lane-image.mjs', import.meta.url).href)) as { TOOLS_DIR: string };

/** The folder of the fetched tools: the one the lane's second pass names, else the image's own. */
const FETCHED = process.env.AIM_BUNDLED_TOOLS_DIR === undefined || process.env.AIM_BUNDLED_TOOLS_DIR === '' ? path.join(TOOLS_DIR, `linux-${process.arch}`) : process.env.AIM_BUNDLED_TOOLS_DIR;

/** The worker's own resolver over `folder` with `pathEnv` as PATH: what the app starts from. */
const resolverOver = (folder: string, pathEnv: string) => createToolResolver({ platform: 'linux', env: { PATH: pathEnv }, toolsDir: undefined, bundledDir: () => folder });

/** The shipped perl of the fetched folder, or undefined when the folder has none (nothing in the image, or the unit run). */
async function shippedPerl(): Promise<ResolvedTool | undefined> {
  return existsSync(FETCHED) ? await resolverOver(FETCHED, '').resolve('perl') : undefined;
}

const PERL = await shippedPerl();

describe.skipIf(PERL === undefined)('ExifTool on the shipped Perl, with a perl that fails first on PATH', { timeout: 60_000 }, () => {
  let dir: string;
  let exiftool: ExifTool;
  let perl: ResolvedTool | undefined;
  let note: string;
  const savedPath = process.env.PATH;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'aim-exiftool-perl-'));
    const bin = path.join(dir, 'bin');
    note = path.join(dir, 'fake-perl-ran');
    await mkdir(bin);
    const fake = path.join(bin, 'perl');
    await writeFile(fake, `#!/bin/sh\necho ran > '${note}'\necho 'fake perl: a perl of the system, never the one to use' >&2\nexit 1\n`);
    await chmod(fake, 0o755);
    // The fake leads the process's own PATH too, so a lookup of perl by exiftool-vendored itself would find it and fail.
    process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ''}`;
    perl = await resolverOver(FETCHED, bin).resolve('perl');
    // The worker's own start: `prepareExiftool` looks the perl and the script up and sets what `getExiftool` builds ExifTool from.
    let handed: ExiftoolSetup | undefined;
    await prepareExiftool({
      platform: 'linux',
      desktop: true,
      resolveTool: async () => perl,
      script: () => exiftoolPath(),
      apply: (setup) => {
        handed = setup;
        setExiftoolSetup(setup);
      },
    });
    expect(handed, 'the setup the worker would hand to ExifTool').toBeDefined();
    expect(handed).not.toBeInstanceOf(Error);
    setExiftoolDesktop(true);
    exiftool = getExiftool();
  });

  afterAll(async () => {
    await endExiftool();
    setExiftoolSetup(undefined);
    setExiftoolDesktop(undefined);
    process.env.PATH = savedPath ?? '';
    await rm(dir, { recursive: true, force: true });
  });

  it('resolves the shipped perl in the fetched folder, not the fake on PATH', () => {
    expect(perl).toMatchObject({ name: 'perl', via: 'bundled', runnable: true });
    expect(realpathSync(perl?.path ?? '').startsWith(realpathSync(FETCHED))).toBe(true);
  });

  it("writes a capture date into a JPEG and reads it back through the shipped perl's own process", async () => {
    const file = path.join(dir, 'a.jpg');
    await writeFile(file, TINY_JPEG);
    await exiftool.write(file, { DateTimeOriginal: '2026:10:23 14:30:12' }, { writeArgs: ['-overwrite_original'] });
    const [dates] = await readDates([{ path: file, mtime: Date.UTC(2024, 4, 1) }], { clockOffsetMs: 0, tz: 'UTC' });
    expect(dates).toMatchObject({ source: 'exif', taken: { year: 2026, month: 10, day: 23, hour: 14, minute: 30, second: 12 } });
  });

  it("runs every ExifTool process as the shipped perl's own file, and the fake on PATH never ran", () => {
    const wanted = realpathSync(perl?.path ?? '');
    expect(exiftool.pids.length).toBeGreaterThan(0);
    for (const pid of exiftool.pids) expect(readlinkSync(`/proc/${pid}/exe`), `process ${pid}`).toBe(wanted);
    expect(existsSync(note)).toBe(false);
  });
});
