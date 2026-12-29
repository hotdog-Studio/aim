import { chmod, mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { SourceType } from '@aim/core/plugins';
import { ACLS_ON_TEMP, denyOwnAccount, restoreAllDenies } from '../../test/helpers/win-acl.ts';
import { builtinSourceTypes } from './index.ts';
import type { DropSource } from './drop.ts';
import type { WriteCheck } from './write-test.ts';

const T0 = Date.parse('2026-11-07T10:00:00.000Z');

let dir: string;
let clock: number;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-drop-type-'));
  clock = T0;
  writable = { ok: true };
  asked = [];
});

afterEach(async () => {
  await restoreAllDenies();
  await rm(dir, { recursive: true, force: true });
});

/** What the write test answers: writable unless a test says otherwise; `asked` is each folder it was asked about. */
let writable: WriteCheck = { ok: true };
let asked: string[] = [];

const dropType = (injected = true): SourceType =>
  builtinSourceTypes({
    drop: {
      settings: () => ({ general: { drop_settle_s: 60, drop_rescan_s: 300, poll_interval_s: 2 } }),
      storedState: () => undefined,
      now: () => clock,
      ...(injected ? { canWrite: (folder: string) => { asked.push(folder); return Promise.resolve(writable); } } : {}),
    },
  }).find((t) => t.typeId === 'drop')!;

type Property = { title?: string; description?: string; widget?: string };

const propertiesOf = (): Record<string, Property> => (z.toJSONSchema(dropType().config) as unknown as { properties: Record<string, Property> }).properties;

/** A drop instance of the folder `dir` with the config `over` laid over the defaults. */
function make(over: Record<string, unknown>): DropSource {
  const type = dropType();
  const config = type.config.parse({ dir, ...over });
  return type.create('ftp', config, { run: () => Promise.reject(new Error('no commands')), log: () => undefined }) as DropSource;
}

async function putCamera(): Promise<void> {
  const file = path.join(dir, 'cam1', 'A.JPG');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, 'abc');
  await utimes(file, new Date(T0 - 10_000), new Date(T0 - 10_000));
}

async function walks(src: DropSource, times: number, everyMs: number): Promise<void> {
  await src.walkNow();
  for (let n = 1; n < times; n += 1) {
    clock += everyMs;
    await src.walkNow();
  }
}

describe('the drop folder source type', () => {
  it('accepts a folder alone: not continuous, a 60 s interval, files kept after import in .aim-done', () => {
    expect(dropType().config.parse({ dir: '/drop' })).toEqual({ dir: '/drop', continuous: false, continuous_interval_s: 60, after_import: 'keep', done_dir: '.aim-done' });
  });

  it.each([15, 3600])('accepts a continuous interval of %i s', (seconds) => {
    expect(dropType().config.safeParse({ dir: '/drop', continuous_interval_s: seconds }).success).toBe(true);
  });

  it.each([14, 3601, 60.5])('refuses a continuous interval of %f s', (seconds) => {
    expect(dropType().config.safeParse({ dir: '/drop', continuous_interval_s: seconds }).success).toBe(false);
  });

  it('titles the folder "Folder", keeping its directory picker', () => {
    expect(propertiesOf().dir).toMatchObject({ title: 'Folder', widget: 'dir' });
  });

  it('describes the folder in one line', () => {
    expect(propertiesOf().dir?.description).toMatch(/^[^\n]+$/);
  });

  it('titles the continuous checkbox', () => {
    expect(propertiesOf().continuous?.title).toBe('Keeps receiving files');
  });

  it('describes the continuous checkbox in one line', () => {
    expect(propertiesOf().continuous?.description).toMatch(/^[^\n]+$/);
  });

  it('titles the interval', () => {
    expect(propertiesOf().continuous_interval_s?.title).toBe('Seconds between batches');
  });

  it('describes the interval in one line', () => {
    expect(propertiesOf().continuous_interval_s?.description).toMatch(/^[^\n]+$/);
  });

  it('settles a folder by its fingerprint when it is not continuous: still settling 15 s after the first walk', async () => {
    await putCamera();
    const src = make({ continuous_interval_s: 15 });
    await walks(src, 2, 15_000);
    expect((await src.poll())[0]?.settling).toBe(true);
  });

  it('polls a continuous folder every continuous_interval_s: settled at the second poll 15 s after the first', async () => {
    await putCamera();
    const src = make({ continuous: true, continuous_interval_s: 15 });
    await walks(src, 2, 15_000);
    expect((await src.poll())[0]?.settling).toBeUndefined();
  });
});

describe('the drop folder source type: after import', () => {
  const ctx = { exporters: [] } as never;

  it.each(['keep', 'move', 'delete'])('accepts after_import %s', (value) => {
    expect(dropType().config.safeParse({ dir: '/drop', after_import: value }).success).toBe(true);
  });

  it('refuses an after_import that is not keep, move or delete', () => {
    expect(dropType().config.safeParse({ dir: '/drop', after_import: 'archive' }).success).toBe(false);
  });

  it('titles and describes after import and the done folder, each in one line', () => {
    expect(propertiesOf().after_import).toMatchObject({ title: 'After import' });
    expect(propertiesOf().after_import?.description).toMatch(/^[^\n]+$/);
    // The help text carries the rule, a file leaves only once it is at every destination that keeps a copy.
    expect(propertiesOf().after_import?.description).toContain('every enabled destination that keeps a copy');
    expect(propertiesOf().done_dir).toMatchObject({ title: 'Done folder' });
    expect(propertiesOf().done_dir?.description).toMatch(/^[^\n]+$/);
  });

  it.each(['.aim-done', '.imported'])('accepts the done folder %s', (name) => {
    expect(dropType().config.safeParse({ dir: '/drop', done_dir: name }).success).toBe(true);
  });

  it.each(['', '.', '..', 'done', '../up', '/abs', 'C:\\abs', 'a/b', '.a\\b'])('refuses the done folder %j: one hidden name under the drop folder', (name) => {
    expect(dropType().config.safeParse({ dir: '/drop', done_dir: name }).success).toBe(false);
  });

  it('refuses at save a move or a delete on a folder that cannot be written to, with the exact text and the system reason', async () => {
    writable = { ok: false, reason: 'EPERM: operation not permitted, open' };
    const type = dropType();
    for (const after_import of ['move', 'delete']) {
      const config = type.config.parse({ dir, after_import });
      expect(await type.validate?.(config, ctx)).toEqual([{ path: 'after_import', message: `AIM cannot write to ${dir}: EPERM: operation not permitted, open` }]);
    }
  });

  it('accepts keep without testing the folder, and a move or a delete on a writable one after testing it', async () => {
    const type = dropType();
    writable = { ok: false, reason: 'EACCES' };
    expect(await type.validate?.(type.config.parse({ dir, after_import: 'keep' }), ctx)).toEqual([]);
    expect(asked).toEqual([]);
    writable = { ok: true };
    expect(await type.validate?.(type.config.parse({ dir, after_import: 'move' }), ctx)).toEqual([]);
    expect(await type.validate?.(type.config.parse({ dir, after_import: 'delete' }), ctx)).toEqual([]);
    expect(asked).toEqual([dir, dir]);
  });

  it('makes no write test for a drop folder that is switched off, whatever its folder: a settings file brings one in switched off with a network folder, which is never touched', async () => {
    const type = dropType();
    writable = { ok: false, reason: 'EACCES' };
    for (const folder of [dir, '\\\\nas.invalid\\drop', '//nas.invalid/drop']) {
      for (const after_import of ['move', 'delete']) {
        expect(await type.validate?.(type.config.parse({ dir: folder, after_import }), ctx, { enabled: false })).toEqual([]);
      }
    }
    expect(asked).toEqual([]);
    // Switched on, the same folder is tested.
    expect(await type.validate?.(type.config.parse({ dir, after_import: 'move' }), ctx, { enabled: true })).toEqual([expect.objectContaining({ path: 'after_import' })]);
    expect(asked).toEqual([dir]);
  });

  it('makes no write test where the save already says no: a folder inside an exporter root, or one that is not absolute', async () => {
    const type = dropType();
    const inside = { exporters: [{ id: 'f1', type: 'folder', name: 'Library', enabled: true, order: 0, config: { root: dir } }] } as never;
    const config = type.config.parse({ dir: path.join(dir, 'drop'), after_import: 'move' });
    expect(await type.validate?.(config, inside)).toEqual([expect.objectContaining({ path: 'dir' })]);
    expect(await type.validate?.(type.config.parse({ dir: 'relative/drop', after_import: 'delete' }), ctx)).toEqual([]);
    expect(asked).toEqual([]);
  });

  describe('a folder made read-only, with the real write test', () => {
    const saveOf = async (after_import: string): Promise<unknown> => {
      const type = dropType(false);
      return await type.validate?.(type.config.parse({ dir, after_import }), ctx);
    };

    // A permission bit means nothing to root or on Windows; the Linux lane runs this as the unprivileged user.
    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('refuses the save of a move or a delete, and takes a keep (POSIX only: mode 555; the Windows twin is an ACL deny)', async () => {
      await chmod(dir, 0o555);
      try {
        for (const after_import of ['move', 'delete']) {
          expect(await saveOf(after_import)).toEqual([{ path: 'after_import', message: expect.stringMatching(/^AIM cannot write to .+: EACCES/) }]);
        }
        expect(await saveOf('keep')).toEqual([]);
      } finally {
        await chmod(dir, 0o755);
      }
    });

    it.skipIf(process.platform !== 'win32' || !ACLS_ON_TEMP)(
      'refuses the save of a move or a delete, and takes a keep (Windows only: real icacls, the twin of mode 555; skipped where the temp folder keeps no access lists)',
      async () => {
        await denyOwnAccount(dir, 'WD,AD');
        for (const after_import of ['move', 'delete']) {
          expect(await saveOf(after_import)).toEqual([{ path: 'after_import', message: expect.stringMatching(/^AIM cannot write to .+: (EPERM|EACCES)/) }]);
        }
        expect(await saveOf('keep')).toEqual([]);
      },
      20_000,
    );

    it('creates no file when the folder only reads (after import: keep): the listing is as it was', async () => {
      await writeFile(path.join(dir, 'A.JPG'), 'abc');
      expect(await saveOf('keep')).toEqual([]);
      expect(await readdir(dir)).toEqual(['A.JPG']);
    });
  });

  it("answers a card the instance's setting unless its rule says otherwise (the hook for the link fast path)", () => {
    const moving = make({ after_import: 'move' }) as DropSource & { afterImportFor(rules?: { after_import?: string } | null): string };
    expect(moving.afterImportFor(null)).toBe('move');
    expect(moving.afterImportFor({})).toBe('move');
    expect(moving.afterImportFor({ after_import: 'keep' })).toBe('keep');
    expect(moving.afterImportFor({ after_import: 'delete' })).toBe('delete');
    const keeping = make({}) as typeof moving;
    expect(keeping.afterImportFor(undefined)).toBe('keep');
    expect(keeping.afterImportFor({ after_import: 'move' })).toBe('move');
  });
});
