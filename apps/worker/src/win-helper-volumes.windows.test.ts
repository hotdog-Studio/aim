// The real aim-helper.exe's volume commands (Task 194; Windows only, skipped with a reason elsewhere or without the in-box C#
// compiler). CARD SAFETY: this file must be incapable of locking, dismounting, ejecting or writing to any volume of the machine
// it runs on. `volume.info` only ever opens a volume asking for no access rights (desired access 0), and `volume.eject` is only called here on letters
// that the helper itself classifies (through volume.info) as refused, or that do not exist, so the refusal rule answers before
// anything is opened. The helper's trace (AIM_HELPER_TRACE=1: every volume open and every control code, on stderr) is what the
// tests read to prove it. The sequence that follows a successful lock is proven in the helper's self-test, against a fake volume.
import { execFile, spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { promisify } from 'node:util';
import { buildHelperExe, buildSelfTestExe, realHelperSkipReason } from '../test/helpers/win-helper-exe.ts';
import { HelperError, WinHelper } from './win-helper.ts';
import type { HelperChild } from './win-helper.ts';

const skip = realHelperSkipReason();
const run = promisify(execFile);
const LETTERS = Array.from({ length: 26 }, (_, i) => String.fromCodePoint(65 + i));
const SD_LIKE_BUSES = new Set(['usb', 'sd', 'mmc']);
const TRACE_PREFIX = 'win-helper: aim-helper: trace: ';
const ALLOWED_QUERY_CODES =new Set(['QUERY_PROPERTY', 'GET_NTFS_VOLUME_DATA']);

interface Info {
  driveType: string;
  bus: string | null;
  fstype: string | null;
  label: string | null;
  serial: string | null;
  serialBits?: number;
  size: number | null;
  hasMedia: boolean;
}

let built: Awaited<ReturnType<typeof buildHelperExe>> | undefined;
let selfTest: Awaited<ReturnType<typeof buildSelfTestExe>> | undefined;
let exe = '';

beforeAll(async () => {
  if (skip !== undefined) return;
  built = await buildHelperExe();
  exe = built.exe;
  selfTest = await buildSelfTestExe();
}, 90_000);

afterAll(async () => {
  await built?.remove();
  await selfTest?.remove();
});

describe.skipIf(skip !== undefined)('the real aim-helper.exe volume commands (Windows only, with the in-box C# compiler)', { timeout: 30_000 }, () => {
  const helpers: WinHelper[] = [];
  let trace: string[] = [];

  beforeEach(() => {
    trace = [];
  });

  afterEach(async () => {
    for (const h of helpers.splice(0)) await h.stop().catch(() => {});
  });

  /** A helper with its trace on; the trace lines (stderr) land in `trace`. */
  async function startHelper(): Promise<WinHelper> {
    const h = await WinHelper.start({
      path: exe,
      spawn: () => spawn(exe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, AIM_HELPER_TRACE: '1' } }) as HelperChild,
      log: (line) => {
        // The client prefixes the helper's stderr lines with `win-helper: `; the helper's own trace lines start `aim-helper: trace: `.
        if (line.startsWith(TRACE_PREFIX)) trace.push(line.slice(TRACE_PREFIX.length));
      },
      restart: 'once-a-minute',
    });
    helpers.push(h);
    // The helper's first trace line says the trace is on: a test that expects NO trace line is then not passing on a trace that never worked
    // (stderr and the reply travel apart, so this waits for it). The tests start from an empty trace.
    await vi.waitFor(() => expect(trace).toContain('trace on'));
    trace = [];
    return h;
  }

  const info = (h: WinHelper, letter: string) => h.request<Info>('volume.info', { letter });
  const systemLetter = (process.env.SystemDrive ?? 'C:').slice(0, 1).toUpperCase();

  /** What volume.info says about every letter of this machine; a letter without a volume is absent. */
  async function survey(h: WinHelper): Promise<Map<string, Info>> {
    const replies = await Promise.all(LETTERS.map((letter) => info(h, letter).catch((e: unknown) => e)));
    const found = new Map<string, Info>();
    replies.forEach((reply, i) => {
      if (reply instanceof HelperError) expect(reply.code).toBe('NOT_FOUND');
      else found.set(LETTERS[i], reply as Info);
    });
    return found;
  }

  /** The control codes and opens the helper traced, as `{ opens, codes }`. */
  const traced = () => ({
    opens: trace.filter((l) => l.startsWith('open ')),
    codes: trace.filter((l) => l.startsWith('ioctl ')).map((l) => l.split(': ')[1]),
  });

  it('lists volume.info and volume.eject in hello', async () => {
    const h = await startHelper();
    expect([h.has('volume.info'), h.has('volume.eject')]).toEqual([true, true]);
    expect(h.has('job.adopt')).toBe(true);
  });

  describe('volume.info', () => {
    it('answers for the system drive with its drive type, bus, file system, label, serial, size and media', async () => {
      const h = await startHelper();
      const reply = await info(h, systemLetter);
      expect(reply).toMatchObject({ driveType: 'fixed', hasMedia: true });
      expect(reply.fstype).toMatch(/^(NTFS|ReFS|exFAT|FAT32)$/);
      expect(typeof reply.label).toBe('string');
      expect(reply.size).toBeGreaterThan(1_000_000_000);
      expect(reply.bus).toMatch(/^[a-z0-9]+$/);
      expect(reply.serial).toMatch(/^(?:[0-9A-F]{8}|[0-9A-F]{16})$/);
    });

    it("has a serial whose low 32 bits are Node's statSync(root).dev (8 uppercase hex digits for a 32-bit serial, 16 for a 64-bit NTFS serial)", async () => {
      const h = await startHelper();
      const reply = await info(h, systemLetter);
      const dev = statSync(`${systemLetter}:\\`).dev;
      // `dev` is the 32-bit volume serial as a number; the helper's serial is that number (or the NTFS serial's low 32 bits) in hex.
      expect(Number.parseInt((reply.serial as string).slice(-8), 16)).toBe(dev);
      expect((reply.serial as string).slice(-8)).toBe(dev.toString(16).toUpperCase().padStart(8, '0'));
    });

    it('says serialBits 32 exactly when an NTFS volume gave only its 32-bit serial', async () => {
      const h = await startHelper();
      const reply = await info(h, systemLetter);
      if (reply.fstype === 'NTFS' && reply.serial?.length === 8) expect(reply.serialBits).toBe(32);
      else expect(reply.serialBits).toBeUndefined();
    });

    it('gives the full 64-bit serial of an NTFS volume without administrator rights (design 6.1, to verify: no fallback needed)', async () => {
      const h = await startHelper();
      const found = await survey(h);
      const ntfs = [...found.values()].filter((v) => v.fstype === 'NTFS');
      expect(ntfs.length).toBeGreaterThan(0); // the system drive is NTFS on every supported Windows install
      for (const reply of ntfs) {
        expect(reply.serial).toMatch(/^[0-9A-F]{16}$/);
        expect(reply.serialBits).toBeUndefined();
      }
    });

    it('takes a lower-case letter and a letter with its colon, and answers the same', async () => {
      const h = await startHelper();
      const upper = await info(h, systemLetter);
      expect(await info(h, systemLetter.toLowerCase())).toEqual(upper);
      expect(await info(h, `${systemLetter}:`)).toEqual(upper);
    });

    it('answers NOT_FOUND for a letter that is no drive', async () => {
      const h = await startHelper();
      const found = await survey(h);
      const unused = LETTERS.filter((l) => !found.has(l));
      expect(unused.length).toBeGreaterThan(0);
      await expect(info(h, unused[0])).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('answers an empty reader slot or optical drive as a letter with no media and nothing else', async () => {
      const h = await startHelper();
      const empties = [...(await survey(h)).values()].filter((v) => !v.hasMedia);
      for (const empty of empties) expect(empty).toMatchObject({ fstype: null, label: null, serial: null, size: null });
    });

    it('answers BAD_REQUEST for a letter that is not one drive letter', async () => {
      const h = await startHelper();
      for (const letter of [undefined, '', 'CD', '1', 5, 'C:\\', '\u00e9', '..']) {
        await expect(h.request('volume.info', { letter }), String(letter)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }
    });

    it('opens every volume of this machine asking for no access rights and sends nothing but queries (card safety)', async () => {
      const h = await startHelper();
      await survey(h);
      const { opens, codes } = traced();
      expect(opens.length).toBeGreaterThan(0);
      expect(opens.filter((l) => !/access=0x0$/.test(l))).toEqual([]);
      expect(codes.filter((c) => !ALLOWED_QUERY_CODES.has(c))).toEqual([]);
    });
  });

  describe('volume.eject (card safety: nothing here is able to eject a volume of this machine)', () => {
    it('refuses the system drive before it opens anything', async () => {
      const h = await startHelper();
      await expect(h.request('volume.eject', { letter: systemLetter })).rejects.toMatchObject({ code: 'REFUSED' });
      expect(trace).toEqual([]);
    });

    it('answers NOT_FOUND for a letter that is no drive, before it opens anything', async () => {
      const h = await startHelper();
      const found = await survey(h);
      const missing = LETTERS.filter((l) => !found.has(l));
      expect(missing.length).toBeGreaterThan(0);
      trace = [];
      await expect(h.request('volume.eject', { letter: missing[0] })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(trace).toEqual([]);
    });

    it('refuses every fixed drive of this machine whose bus is not USB, SD or MMC, and sends the volume no control code but a query', async () => {
      const h = await startHelper();
      const found = await survey(h);
      const refusable = [...found].filter(([letter, v]) => letter !== systemLetter && v.driveType === 'fixed' && !SD_LIKE_BUSES.has(v.bus ?? ''));
      trace = [];
      await Promise.all(refusable.map(([letter]) => expect(h.request('volume.eject', { letter }), letter).rejects.toMatchObject({ code: 'REFUSED' })));
      const { opens, codes } = traced();
      expect(opens.filter((l) => !/access=0x0$/.test(l))).toEqual([]);
      expect(codes.filter((c) => c !== 'QUERY_PROPERTY')).toEqual([]);
    });

    it('answers BAD_REQUEST for a letter that is not one drive letter', async () => {
      const h = await startHelper();
      for (const letter of [undefined, '', 'CD', '1', 5, 'C:\\']) {
        await expect(h.request('volume.eject', { letter }), String(letter)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }
      expect(trace).toEqual([]);
    });
  });

  describe('the eject sequence and the refusal rule, against a fake volume (the helper self-test)', () => {
    it('sends nothing after a lock that never succeeds, goes lock, dismount, allow removal, eject in that order, and refuses what the rule says', async () => {
      const result = await run(selfTest?.exe ?? '', [], { windowsHide: true });
      expect(result.stdout).toContain('self-test: all');
      // A failing case prints a line that starts "FAIL " (some passing cases' names mention FAILED).
      expect(result.stdout).not.toMatch(/^FAIL /m);
    });
  });
});
