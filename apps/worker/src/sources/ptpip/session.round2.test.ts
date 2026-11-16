import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManualTimers } from '../../../test/helpers/manual-timers.ts';
import { CODE, T, dataPhase, packet, response, startResponder, u32, u64 } from '../../../test/fixtures/ptpip-responder.ts';
import type { Responder, ResponderOptions } from '../../../test/fixtures/ptpip-responder.ts';
import { OP, ProtocolError } from './packets.ts';
import { CANCEL_GRACE_MS, CancelledError, OPERATION_TIMEOUT_MS, PtpIpSession, RATE_WINDOW_MS, realTimers } from './session.ts';
import type { ByteSink } from './session.ts';

/**
 * Task 202 fix round 2, the session: a slow DISK of ours is never the camera's fault (the peer's clocks measure only the time spent waiting
 * for the peer), and what bounds a sink that never returns is the job's cancel. Every timeout is the injected clock's (R501).
 */

const GUID = Buffer.alloc(16, 7);
const MIB = 1024 * 1024;
let responder: Responder;
let timers: ManualTimers;
const sessions: PtpIpSession[] = [];

const start = async (options: ResponderOptions = {}): Promise<void> => {
  responder = await startResponder(options);
};
async function open(): Promise<PtpIpSession> {
  const session = await PtpIpSession.open({ host: responder.host, port: responder.port, guid: GUID, friendlyName: 'AIM', timers });
  sessions.push(session);
  return session;
}

beforeEach(() => {
  timers = new ManualTimers();
});
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close().catch(() => undefined)));
  await responder?.close();
});

/** A sink whose writes wait for the test: `gate()` lets the pending one through; `begun` resolves when a write is waiting. */
function gatedSink(): { sink: ByteSink; written: () => number; waiting: () => boolean; release: () => void; begun: () => Promise<void> } {
  let bytes = 0;
  let waiting = false;
  let release: () => void = () => undefined;
  let begun: () => void = () => undefined;
  let began = new Promise<void>((resolve) => {
    begun = resolve;
  });
  return {
    sink: {
      write: (chunk) => {
        if (waiting) return Promise.resolve();
        waiting = true;
        begun();
        return new Promise<void>((resolve) => {
          release = () => {
            waiting = false;
            bytes += chunk.length;
            began = new Promise<void>((r) => {
              begun = r;
            });
            resolve();
          };
        });
      },
    },
    written: () => bytes,
    waiting: () => waiting,
    release: () => release(),
    begun: () => began,
  };
}

describe('our own slow sink is never charged to the camera', () => {
  it('survives a sink that stalls for far longer than the stall wait, while the camera is healthy: no stall timer runs, and the rate window is judged on the camera’s time', async () => {
    await start({ objects: [{ handle: 1, storage: 0x10001, parent: 0, name: 'A.MP4', content: Buffer.alloc(300_000, 5) }], chunk: 64 * 1024 });
    const session = await open();
    const gate = gatedSink();
    const call = session.getObject(1, gate.sink, { expected: 300_000 });
    await gate.begun();

    // The first write is stuck: nothing waits on the camera now, so no stall wait is running.
    expect(timers.pending).not.toContain(OPERATION_TIMEOUT_MS);
    // A minute and a half of the disk's time passes; the rate window closes in the middle of it.
    timers.advance(90_000);
    timers.fire(OPERATION_TIMEOUT_MS);
    timers.fire(RATE_WINDOW_MS);
    expect(session.alive).toBe(true);
    // The disk comes back and the transfer finishes.
    const finish = async (): Promise<void> => {
      for (let i = 0; i < 80 && gate.written() < 300_000; i++) {
        await vi.waitFor(() => expect(gate.waiting()).toBe(true)); // NOSONAR S9382: one write at a time
        gate.release();
        await new Promise<void>((resolve) => setImmediate(resolve)); // NOSONAR S9382: let the next chunk be read
      }
    };
    await finish();
    expect(await call).toEqual({ received: 300_000 });
  });

  it('still cuts off a camera that is slow while the sink is fast (the rate window counts the camera’s time)', async () => {
    await start();
    const session = await open();
    let socket: net.Socket | undefined;
    responder.options.script = (op, tx, _p, ctx) => {
      if (op !== OP.GetObject) return undefined;
      socket = ctx.socket;
      return [packet(T.StartData, u32(tx), u64(100 * MIB)), packet(T.Data, u32(tx), Buffer.alloc(1))];
    };
    const sink: ByteSink = { write: () => Promise.resolve() };
    const call = session.getObject(1, sink);
    const outcome = expect(call).rejects.toThrow(/slower than/);
    await timers.whenArmed(RATE_WINDOW_MS);
    await vi.waitFor(() => expect(socket).toBeDefined());
    timers.advance(RATE_WINDOW_MS);
    timers.fire(RATE_WINDOW_MS);
    await outcome;
  });

  it('honours a cancel while the sink is stuck: the Cancel packet goes, the grace passes, the session is closed and the call is cancelled', async () => {
    await start({ objects: [{ handle: 1, storage: 0x10001, parent: 0, name: 'A.MP4', content: Buffer.alloc(300_000, 5) }], chunk: 64 * 1024 });
    const session = await open();
    const gate = gatedSink();
    const abort = new AbortController();
    const call = session.getObject(1, gate.sink, { signal: abort.signal });
    const outcome = expect(call).rejects.toBeInstanceOf(CancelledError);
    await gate.begun();
    abort.abort();
    // The Cancel packet reaches the camera, which is healthy; the grace is what ends a call whose disk will not answer.
    await vi.waitFor(() => expect(responder.seen.some((s) => s.type === T.Cancel)).toBe(true));
    await timers.whenArmed(CANCEL_GRACE_MS);
    timers.fire(CANCEL_GRACE_MS);
    await outcome;
    expect(session.alive).toBe(false);
    await vi.waitFor(() => expect(responder.open).toBe(0));
  });
});

describe('a handle list too long for one answer says what happened', () => {
  it.each([
    ['an answer announced longer than 100000 handles', (tx: number) => [packet(T.StartData, u32(tx), u64(500_000))]],
    ['a count above 100000 in a dataset that fits its cap', (tx: number) => [...dataPhase(tx, Buffer.concat([u32(100_001), Buffer.alloc(4)])), response(CODE.OK, tx)]],
  ])('refuses %s with a message that names the limit and the way out', async (_name, answer) => {
    await start();
    const session = await open();
    responder.options.script = (op, tx) => (op === OP.GetObjectHandles ? answer(tx) : undefined);

    const failure = await session.objectHandles(0x10001).then(
      () => new Error('listed'),
      (e: unknown) => e as Error,
    );
    expect(failure).toBeInstanceOf(ProtocolError);
    expect(failure.message).toMatch(/more than 100000 objects in one answer/);
    expect(failure.message).toMatch(/folder/);
    expect(session.alive).toBe(false);
  });
});

describe('the real clock of the session', () => {
  it('M5: measures with a clock that only runs forward, not the wall clock, so a clock change during a transfer cannot miscount the sink', () => {
    const reading = realTimers.now?.() ?? Number.NaN;
    // The wall clock reads about 1.7e12 ms; a monotonic one reads the time since the process began.
    expect(Math.abs(reading - performance.now())).toBeLessThan(1000);
    expect(reading).toBeLessThan(Date.now() / 2);
  });
});
