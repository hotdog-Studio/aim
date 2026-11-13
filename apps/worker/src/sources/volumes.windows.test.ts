// The volumes source against the REAL helper on a real Windows machine (Task 193; Windows only, skipped with a reason elsewhere or without the
// in-box C# compiler). CARD SAFETY: this file never requests `volume.eject` and cannot lock, dismount, eject or write to any volume of the
// machine it runs on: the source is only polled, the helper's trace (AIM_HELPER_TRACE=1) is read to prove every volume was opened with no
// access and sent nothing but queries, and the helper's request log is read to prove no eject was asked. What it lists is judged against an
// independent reading of the helper's own `volume.info` answers, so a machine that does have a USB stick still passes; on the development PC
// (C: and D: fixed non-USB disks, E: an empty optical drive) the expectation is that NO card is listed.
import { spawn } from 'node:child_process';
import { buildHelperExe, realHelperSkipReason } from '../../test/helpers/win-helper-exe.ts';
import { HelperError, WinHelper } from '../win-helper.ts';
import type { HelperChild } from '../win-helper.ts';
import { listerFor } from './volume-lister.ts';
import type { VolumeHelper } from './volume-lister.ts';
import { VolumesSource } from './volumes.ts';

const skip = realHelperSkipReason();
const LETTERS = Array.from({ length: 26 }, (_, i) => String.fromCodePoint(65 + i));
const CARD_BUSES = new Set(['usb', 'sd', 'mmc']);
const NEVER = new Set(['network', 'ramdisk', 'cdrom', 'unknown']);
const TRACE_PREFIX = 'win-helper: aim-helper: trace: ';
const QUERY_CODES = new Set(['QUERY_PROPERTY', 'GET_NTFS_VOLUME_DATA']);

interface Info {
  driveType: string;
  bus: string | null;
  hasMedia: boolean;
}

let built: Awaited<ReturnType<typeof buildHelperExe>> | undefined;

beforeAll(async () => {
  if (skip === undefined) built = await buildHelperExe();
}, 90_000);

afterAll(async () => {
  await built?.remove();
});

describe.skipIf(skip !== undefined)('the volumes source over the real aim-helper.exe (Windows only)', { timeout: 30_000 }, () => {
  let helper: WinHelper | undefined;
  let trace: string[];
  let sent: string[];

  beforeEach(() => {
    trace = [];
    sent = [];
  });

  afterEach(async () => {
    await helper?.stop().catch(() => {});
    helper = undefined;
  });

  /** The device helper, started as the worker starts it, with the trace on; every request it is given is recorded. */
  async function start(): Promise<{ raw: WinHelper; recording: VolumeHelper }> {
    const exe = built!.exe;
    const raw = await WinHelper.start({
      path: exe,
      spawn: () => spawn(exe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, AIM_HELPER_TRACE: '1' } }) as HelperChild,
      log: (line) => {
        if (line.startsWith(TRACE_PREFIX)) trace.push(line.slice(TRACE_PREFIX.length));
      },
      restart: 'once-a-minute',
    });
    helper = raw;
    const recording: VolumeHelper = {
      has: (cmd) => raw.has(cmd),
      request: (cmd, args, opts) => {
        sent.push(cmd);
        return raw.request(cmd, args, opts);
      },
    };
    return { raw, recording };
  }

  it('lists exactly the volumes that are cards by the helper\'s own answers (none on the development PC), asks no eject, and opens every volume with no access', async () => {
    const { raw, recording } = await start();
    const systemDrive = process.env.SystemDrive ?? 'C:';
    const lister = listerFor('win32', { helper: () => recording, log: () => {} });
    const source = new VolumesSource({ lister: lister!, instance: 'volumes', ownRoots: () => [], systemDrive, log: () => {}, platform: 'win32' });

    const devices = await source.poll();
    await source.poll();

    // The expectation, from the helper's reply for every letter (a separate reading, not the lister's).
    const expected: string[] = [];
    const replies = await Promise.all(LETTERS.map((letter) => raw.request<Info>('volume.info', { letter }).catch((e: unknown) => e)));
    replies.forEach((reply, i) => {
      if (reply instanceof HelperError) return;
      const { driveType, bus, hasMedia } = reply as Info;
      const letter = LETTERS[i]!;
      const card = hasMedia && !NEVER.has(driveType) && (driveType === 'removable' || CARD_BUSES.has(bus ?? ''));
      if (card && `${letter}:`.toLowerCase() !== systemDrive.toLowerCase()) expected.push(`${letter}:\\`);
    });
    expect(devices.map((d) => d.devPath).toSorted()).toEqual(expected.toSorted());
    // On the development PC (C: and D: fixed, non-USB; E: an empty optical drive) that is no card at all.

    // Card safety: no eject was requested, every volume was opened with no access, and only queries were sent to it.
    expect(sent).not.toContain('volume.eject');
    expect(sent.every((c) => c === 'volume.info')).toBe(true);
    const opens = trace.filter((l) => l.startsWith('open '));
    expect(opens.filter((l) => !/access=0x0$/.test(l))).toEqual([]);
    const codes = trace.filter((l) => l.startsWith('ioctl ')).map((l) => l.split(': ')[1]!);
    expect(codes.filter((c) => !QUERY_CODES.has(c))).toEqual([]);
    expect(trace.some((l) => /EJECT|DISMOUNT|LOCK|MEDIA_REMOVAL/.test(l))).toBe(false);
  });

  it('asks the helper again for no letter whose answer has not changed (the cheap poll)', async () => {
    const { recording } = await start();
    const lister = listerFor('win32', { helper: () => recording, log: () => {} });
    await lister!.list();
    const first = sent.length;
    await lister!.list();
    expect(sent.length).toBe(first);
  });
});
