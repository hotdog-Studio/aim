import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { SourceType } from '@aim/core/plugins';
import { builtinSourceTypes } from './index.ts';
import type { DropSource } from './drop.ts';

const T0 = Date.parse('2026-11-07T10:00:00.000Z');

let dir: string;
let clock: number;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-drop-type-'));
  clock = T0;
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const dropType = (): SourceType => builtinSourceTypes({ drop: { settings: () => ({ general: { drop_settle_s: 60, drop_rescan_s: 300, poll_interval_s: 2 } }), storedState: () => undefined, now: () => clock } }).find((t) => t.typeId === 'drop')!;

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
  it('accepts a folder alone: not continuous, a 60 s interval', () => {
    expect(dropType().config.parse({ dir: '/drop' })).toEqual({ dir: '/drop', continuous: false, continuous_interval_s: 60 });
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
