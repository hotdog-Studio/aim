// The USB camera source against the REAL helper on a real Windows machine (Task 205; Windows only, skipped with a reason elsewhere or without the
// in-box C# compiler). CARD SAFETY: this file asks the helper for `wpd.list` and nothing else. It opens no device for reading files and writes
// nothing; the helper's trace (AIM_HELPER_TRACE=1) shows every device it opened was opened with read access only. What the source lists is
// judged against an independent `wpd.list` of the helper's own, so a PC that does have a camera or a phone plugged in still passes; on the
// development PC Windows lists no portable device at all, so no camera is listed.
import { spawn } from 'node:child_process';
import { buildHelperExe, realHelperSkipReason } from '../../test/helpers/win-helper-exe.ts';
import { WinHelper } from '../win-helper.ts';
import type { HelperChild } from '../win-helper.ts';
import { WpdSource } from './wpd.ts';
import type { WpdHelper } from './camera/wpd-transport.ts';

const skip = realHelperSkipReason();
const TRACE_PREFIX = 'win-helper: aim-helper: trace: ';

let built: Awaited<ReturnType<typeof buildHelperExe>> | undefined;

beforeAll(async () => {
  if (skip === undefined) built = await buildHelperExe();
}, 90_000);

afterAll(async () => {
  await built?.remove();
});

describe.skipIf(skip !== undefined)('the USB camera source over the real aim-helper.exe (Windows only)', { timeout: 30_000 }, () => {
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

  /** The device helper as the worker starts it, with the trace on; every request it is given is recorded. */
  async function start(): Promise<{ raw: WinHelper; recording: WpdHelper }> {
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
    const recording: WpdHelper = {
      has: (cmd) => raw.has(cmd),
      request: (cmd, args, opts) => {
        sent.push(cmd);
        return raw.request(cmd, args, opts);
      },
    };
    return { raw, recording };
  }

  it('has the portable-device commands, lists the cameras the helper itself lists (none on the development PC), and sends nothing but wpd.list', async () => {
    const { raw, recording } = await start();
    expect(raw.has('wpd.list')).toBe(true);
    const source = new WpdSource({ helper: () => recording, log: () => {} });

    const devices = await source.poll();
    await source.poll();

    // The expectation, from the helper's own list (a separate reading, not the transport's): the protocols it lists are MTP or PTP only.
    const reply = await raw.request<{ devices: Array<{ id: string; protocol: string }>; unreadable: Array<{ id: string }> }>('wpd.list');
    expect(reply.devices.every((d) => /^(?:MTP|PTP)/i.test(d.protocol))).toBe(true);
    // Never more cameras than the helper lists; with nothing plugged in (the development PC) none.
    expect(devices.length).toBeLessThanOrEqual(reply.devices.length + reply.unreadable.length);
    if (reply.devices.length + reply.unreadable.length === 0) expect(devices).toEqual([]);
    // The helper never lists mass storage, so a card reader on this PC is not here as a camera (the `volumes` source has it).
    expect(devices.every((d) => d.id.startsWith('ptp-'))).toBe(true);

    // Card safety: only wpd.list (and the startup hello, which is not a request through the recorder) was sent.
    expect(sent.filter((c) => c !== 'wpd.list')).toEqual([]);
    expect(sent.length).toBeGreaterThan(0);
    // Every device the helper opened, it opened for reading only.
    const opens = trace.filter((l) => l.startsWith('wpd open '));
    expect(opens.filter((l) => !/access=0x80000000/.test(l))).toEqual([]);
    expect(trace.some((l) => /write|delete|format|create/i.test(l))).toBe(false);
  });

  it('asks again at every poll (cheap: the helper remembers who it identified) and never twice at once', async () => {
    const { recording } = await start();
    const source = new WpdSource({ helper: () => recording, log: () => {} });
    await Promise.all([source.poll(), source.poll(), source.poll()]);
    // Three polls at once are one outstanding list.
    expect(sent).toEqual(['wpd.list']);
    await source.poll();
    expect(sent).toEqual(['wpd.list', 'wpd.list']);
  });
});

