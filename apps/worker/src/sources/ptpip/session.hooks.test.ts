import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManualTimers } from '../../../test/helpers/manual-timers.ts';
import { startResponder } from '../../../test/fixtures/ptpip-responder.ts';
import type { Responder } from '../../../test/fixtures/ptpip-responder.ts';
import { OP } from './packets.ts';
import { HOOK_TIMEOUT_MS, OPERATION_TIMEOUT_MS, PtpIpSession, PtpIpTimeoutError, TRANSACTION_DEADLINE_MS } from './session.ts';
import type { MakerSteps, SessionOptions } from './session.ts';

/**
 * Task 203 (the first thing, from Task 202's review, M4): a maker's hook is raced against the session's abort and bounded as a whole by
 * `HOOK_TIMEOUT_MS` on the injected clock, so a hook that waits for anything other than `session.send` can never hang `open` (or a listing).
 * Every wait here is the manual clock's; nothing waits in real time (R501).
 */

const GUID = Buffer.alloc(16, 7);
let responder: Responder;
let timers: ManualTimers;
const sessions: PtpIpSession[] = [];

const maker = (over: Partial<MakerSteps> = {}): MakerSteps => ({ name: 'hooked', matches: () => true, extraOperations: [0x9801], ...over });
const never = (): Promise<void> => new Promise<void>(() => undefined);
const open = (over: Partial<SessionOptions> = {}): Promise<PtpIpSession> =>
  PtpIpSession.open({ host: responder.host, port: responder.port, guid: GUID, friendlyName: 'AIM', timers, ...over }).then((s) => {
    sessions.push(s);
    return s;
  });

beforeEach(async () => {
  timers = new ManualTimers();
  responder = await startResponder();
});
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close().catch(() => undefined)));
  await responder.close();
});

describe('the bound on a maker hook (R501: the injected clock)', () => {
  it('is its own number, apart from the transaction deadline and the stall wait, so a test (and a reader) can tell the timers apart', () => {
    expect(HOOK_TIMEOUT_MS).toBe(90_000);
    expect([TRANSACTION_DEADLINE_MS, OPERATION_TIMEOUT_MS]).not.toContain(HOOK_TIMEOUT_MS);
  });

  it('ends a beforeOpen that never settles: the open fails with a timeout naming the hook, both connections are closed, OpenSession was never sent', async () => {
    const call = open({ makers: [maker({ beforeOpen: never })] });
    const outcome = expect(call).rejects.toThrow(PtpIpTimeoutError);
    await timers.whenArmed(HOOK_TIMEOUT_MS);
    timers.fire(HOOK_TIMEOUT_MS);
    await outcome;
    await expect(call).rejects.toThrow('beforeOpen');
    await vi.waitFor(() => expect(responder.open).toBe(0));
    expect(responder.seen.some((s) => s.op === OP.OpenSession)).toBe(false);
    expect(timers.pending).toEqual([]);
  });

  it('ends an afterInit that never settles in the same way', async () => {
    const call = open({ makers: [maker({ afterInit: never })] });
    const outcome = expect(call).rejects.toThrow('afterInit');
    await timers.whenArmed(HOOK_TIMEOUT_MS);
    timers.fire(HOOK_TIMEOUT_MS);
    await outcome;
    await vi.waitFor(() => expect(responder.open).toBe(0));
  });

  it('cannot be acted on by a hook that settles late: its send is refused by the closed session and no request reaches the camera', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let late: unknown;
    const call = open({
      makers: [
        maker({
          afterInit: async (s) => {
            await gate;
            late = await s.send(0x9801).catch((e: unknown) => e);
          },
        }),
      ],
    });
    const outcome = expect(call).rejects.toThrow(PtpIpTimeoutError);
    await timers.whenArmed(HOOK_TIMEOUT_MS);
    timers.fire(HOOK_TIMEOUT_MS);
    await outcome;
    await vi.waitFor(() => expect(responder.open).toBe(0));
    const before = responder.seen.length;

    release();
    await vi.waitFor(() => expect(late).toBeInstanceOf(Error));
    expect((late as Error).message).toContain('did not answer in time');
    expect(responder.seen).toHaveLength(before);
    expect(responder.seen.some((s) => s.op === 0x9801)).toBe(false);
  });

  it('is raced against the session’s abort: a cancel ends a hung hook at once, with no timer fired', async () => {
    const abort = new AbortController();
    const reason = new Error('the job was cancelled');
    let inHook!: () => void;
    const entered = new Promise<void>((resolve) => {
      inHook = resolve;
    });
    const call = open({
      signal: abort.signal,
      makers: [
        maker({
          beforeOpen: () => {
            inHook();
            return never();
          },
        }),
      ],
    });
    const outcome = expect(call).rejects.toBe(reason);
    await entered;
    abort.abort(reason);
    await outcome;
    await vi.waitFor(() => expect(responder.open).toBe(0));
    expect(timers.pending).toEqual([]);
  });

  it('bounds a hook that sends requests too: a loop of requests that never ends is cut at the hook’s total, not only per request', async () => {
    let sent = 0;
    const call = open({
      makers: [
        maker({
          afterInit: async (s) => {
            for (;;) {
              await s.send(0x9801); // NOSONAR S9382: the loop is the point of the test
              sent++;
            }
          },
        }),
      ],
    });
    const outcome = expect(call).rejects.toThrow('afterInit');
    await vi.waitFor(() => expect(sent).toBeGreaterThan(5));
    await timers.whenArmed(HOOK_TIMEOUT_MS);
    timers.fire(HOOK_TIMEOUT_MS);
    await outcome;
    await vi.waitFor(() => expect(responder.open).toBe(0));
  });

  it('lets a hook that finishes in time through, and leaves no timer of its own armed', async () => {
    const calls: string[] = [];
    const session = await open({
      makers: [
        maker({
          beforeOpen: async (s) => {
            calls.push('beforeOpen');
            await s.send(0x9801);
          },
          afterInit: async (s) => {
            calls.push('afterInit');
            await s.send(0x9801);
          },
        }),
      ],
    });
    expect(calls).toEqual(['beforeOpen', 'afterInit']);
    expect(session.alive).toBe(true);
    expect(timers.pending).not.toContain(HOOK_TIMEOUT_MS);
    expect(timers.delays).toContain(HOOK_TIMEOUT_MS);
  });

  it('turns a hook that throws before it returns a promise into a failed open, not a crash', async () => {
    const boom = (): Promise<void> => {
      throw new Error('this hook threw at once');
    };
    await expect(open({ makers: [maker({ beforeOpen: boom })] })).rejects.toThrow('this hook threw at once');
    await expect(open({ makers: [maker({ afterInit: boom })] })).rejects.toThrow('this hook threw at once');
    await vi.waitFor(() => expect(responder.open).toBe(0));
  });

  it('applies to beforeList too, which the session runs for the transport: a hung one ends the session with a timeout', async () => {
    const session = await open({ makers: [maker({ beforeList: never })] });
    const call = session.beforeList();
    const outcome = expect(call).rejects.toThrow('beforeList');
    await timers.whenArmed(HOOK_TIMEOUT_MS);
    timers.fire(HOOK_TIMEOUT_MS);
    await outcome;
    expect(session.alive).toBe(false);
  });

  it('runs beforeList only for the picked module and does nothing when there is none', async () => {
    const plain = await open();
    await expect(plain.beforeList()).resolves.toBeUndefined();
    await plain.close();
    let ran = 0;
    const picked = await open({
      makers: [
        maker({ name: 'other', matches: () => false, beforeList: () => (ran += 100, Promise.resolve()) }),
        maker({ name: 'picked', beforeList: () => (ran++, Promise.resolve()) }),
      ],
    });
    await picked.beforeList();
    expect(ran).toBe(1);
  });
});
