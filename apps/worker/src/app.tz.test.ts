import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorker } from './app.ts';
import type { WorkerHandle } from './app.ts';
import type { PtpIpContext } from './sources/ptpip.ts';
import type { WpdContext } from './sources/wpd.ts';

// What the two camera types are given: the zone the worker renders dates in is its own `TZ` (the env it was built with), which is not
// necessarily this process's (final wave, join-up b). Both builders are wrapped, not replaced: the worker runs on them as ever.
const wpdContexts = vi.hoisted(() => [] as WpdContext[]);
const ptpipContexts = vi.hoisted(() => [] as PtpIpContext[]);
vi.mock('./sources/wpd.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sources/wpd.ts')>();
  return {
    ...actual,
    wpdTypeFor: (platform: Parameters<typeof actual.wpdTypeFor>[0], ctx: WpdContext) => {
      wpdContexts.push(ctx);
      return actual.wpdTypeFor(platform, ctx);
    },
  };
});
vi.mock('./sources/ptpip.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sources/ptpip.ts')>();
  return {
    ...actual,
    ptpipType: (ctx?: PtpIpContext) => {
      if (ctx !== undefined) ptpipContexts.push(ctx);
      return actual.ptpipType(ctx);
    },
  };
});

let dir: string;
let worker: WorkerHandle | undefined;

beforeEach(async () => {
  wpdContexts.length = 0;
  ptpipContexts.length = 0;
  dir = await mkdtemp(path.join(tmpdir(), 'aim-app-tz-'));
});
afterEach(async () => {
  await worker?.stop(1000).catch(() => undefined);
  worker = undefined;
  await rm(dir, { recursive: true, force: true });
});

describe('createWorker gives the camera types the worker’s own zone', () => {
  it.each(['Europe/Berlin', undefined])('TZ=%s of the worker’s env reaches the USB and the network camera contexts', async (tz) => {
    worker = await createWorker({
      configDir: dir,
      port: 0,
      log: () => {},
      platform: 'win32',
      run: () => Promise.resolve({ stdout: '', stderr: '', code: 0 }),
      env: { AIM_FAKE_DEVICES: path.join(dir, 'fake'), ...(tz === undefined ? {} : { TZ: tz }) },
    });
    expect(wpdContexts.map((c) => c.tz)).toEqual([tz]);
    expect(ptpipContexts.map((c) => c.tz)).toEqual([tz]);
  }, 20_000);
});
