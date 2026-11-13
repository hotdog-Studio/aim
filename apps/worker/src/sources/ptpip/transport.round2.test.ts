import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Materialized } from '@aim/core/plugins';
import { ManualTimers } from '../../../test/helpers/manual-timers.ts';
import { startResponder } from '../../../test/fixtures/ptpip-responder.ts';
import type { Obj, Responder, ResponderOptions } from '../../../test/fixtures/ptpip-responder.ts';
import type { CameraFile, CameraListing, CameraPort } from '../camera/transport.ts';
import { OP } from './packets.ts';
import { CANCEL_GRACE_MS, HOOK_TIMEOUT_MS } from './session.ts';
import type { MakerSteps } from './session.ts';
import { PtpIpTransport, memoryGuids } from './transport.ts';
import type { LocalStore } from './transport.ts';

/**
 * Task 202 fix round 2, the transport: a cancel reaches a LISTING (it ends within one request's bound, the session is closed, nothing is
 * listed), a cancel reaches a copy whose sink is stuck, and a maker's beforeList hook runs between the open and the first request.
 */

const STORE = 0x10001;
let responder: Responder;
let timers: ManualTimers;
let work: string;

beforeEach(async () => {
  timers = new ManualTimers();
  work = await mkdtemp(path.join(tmpdir(), 'aim-ptpip-r2-'));
});
afterEach(async () => {
  await responder?.close();
  await rm(work, { recursive: true, force: true });
});

const start = async (options: ResponderOptions = {}): Promise<void> => {
  responder = await startResponder(options);
};
const transportOf = (extra: Partial<ConstructorParameters<typeof PtpIpTransport>[0]> = {}): PtpIpTransport =>
  new PtpIpTransport({ cameras: [responder.address], timers, guids: memoryGuids(), ...extra });
const portOf = async (transport: PtpIpTransport): Promise<CameraPort> => (await transport.detect())[0] as CameraPort;
const files = (n: number): Obj[] => Array.from({ length: n }, (_, i) => ({ handle: i + 1, storage: STORE, parent: 0, name: `F${i}.JPG`, content: Buffer.from('x') }));
const infoRequests = (): number[] => responder.seen.filter((s) => s.op === OP.GetObjectInfo).map((s) => (s.params as number[])[0] as number);

describe('a cancel reaches a listing', () => {
  it('ends a long listing at once when the camera stops answering in the middle: the session is closed, nothing is listed, no timer was waited out', async () => {
    await start({ objects: files(40), script: (op, _tx, params) => (op === OP.GetObjectInfo && params[0] === 10 ? [] : undefined) });
    const transport = transportOf();
    const abort = new AbortController();
    const call = transport.list(await portOf(transport), abort.signal);
    const outcome = expect(call).rejects.toThrow('Cancelled');
    await vi.waitFor(() => expect(infoRequests()).toContain(10));
    abort.abort();
    await outcome;

    expect(infoRequests().filter((h) => h > 10)).toEqual([]);
    await vi.waitFor(() => expect(responder.open).toBe(0));
    expect(timers.pending).toEqual([]);
  });

  it('ends it between two requests when the abort comes while the camera is answering: no request is sent after it', async () => {
    const abort = new AbortController();
    await start({
      objects: files(40),
      script: (op, _tx, params) => {
        if (op === OP.GetObjectInfo && params[0] === 5) abort.abort();
        return undefined;
      },
    });
    const transport = transportOf();
    await expect(transport.list(await portOf(transport), abort.signal)).rejects.toThrow('Cancelled');
    await vi.waitFor(() => expect(responder.open).toBe(0));
    expect(Math.max(...infoRequests())).toBeLessThanOrEqual(6);
  });

  it('does not even connect when the job was cancelled before the listing', async () => {
    await start({ objects: files(3) });
    const transport = transportOf();
    const abort = new AbortController();
    abort.abort();

    await expect(transport.list(await portOf(transport), abort.signal)).rejects.toThrow('Cancelled');
    expect(responder.seen.filter((s) => s.op === OP.GetStorageIDs)).toEqual([]);
  });

  it('lists as before when there is no signal, or one that is never aborted', async () => {
    await start({ objects: files(4) });
    const transport = transportOf();
    const port = await portOf(transport);
    expect(((await transport.list(port)) as CameraListing).files).toHaveLength(4);
    expect(((await transport.list(port, new AbortController().signal)) as CameraListing).files).toHaveLength(4);
  });
});

describe('a cancel reaches a copy whose disk is stuck', () => {
  it('ends the copy as cancelled once the grace has passed, and renames nothing', async () => {
    await start({ objects: [{ handle: 1, storage: STORE, parent: 0, name: 'A.MP4', content: Buffer.alloc(300_000, 3) }], chunk: 64 * 1024 });
    let began!: () => void;
    const stuck = new Promise<void>((resolve) => {
      began = resolve;
    });
    let committed = 0;
    const store: LocalStore = {
      begin: () =>
        Promise.resolve({
          write: () => {
            began();
            return new Promise<void>(() => undefined);
          },
          commit: () => {
            committed++;
            return Promise.resolve(true);
          },
          abort: () => Promise.resolve(),
        }),
    };
    const transport = transportOf({ store });
    const listed = ((await transport.list(await portOf(transport))) as CameraListing).files as CameraFile[];
    const abort = new AbortController();
    const results: Promise<Materialized[]> = (async () => {
      const out: Materialized[] = [];
      for await (const r of transport.fetch(await portOf(transport), listed, work, abort.signal)) out.push(r);
      return out;
    })();
    await stuck;
    abort.abort();
    await timers.whenArmed(CANCEL_GRACE_MS);
    timers.fire(CANCEL_GRACE_MS);

    expect(await results).toEqual(listed.map((file) => ({ file, error: 'Download failed: Cancelled' })));
    expect(committed).toBe(0);
  });
});

describe('a maker’s beforeList and afterInit hooks (hook points only; no maker module exists yet)', () => {
  const calls: string[] = [];
  const maker = (): MakerSteps => ({
    name: 'fixture',
    matches: (info) => info.model === 'Fixture One',
    extraOperations: [0x9801],
    afterInit: async (s) => {
      calls.push('afterInit');
      await s.send(0x9801);
    },
    beforeList: async (s) => {
      calls.push('beforeList');
      await s.send(0x9801);
    },
  });
  beforeEach(() => {
    calls.length = 0;
  });

  it('runs beforeList after the open and before the first listing request, and only for a listing', async () => {
    await start({ objects: files(1) });
    const transport = transportOf({ makers: [maker()] });
    const port = await portOf(transport);

    await transport.identify(port, 10_000);
    expect(calls).toEqual(['afterInit']);
    calls.length = 0;
    await transport.list(port);
    expect(calls).toEqual(['afterInit', 'beforeList']);
    const ops = responder.seen.filter((s) => s.op !== undefined).map((s) => s.op);
    // The listing session: DeviceInfo, OpenSession, afterInit's operation, beforeList's operation, then the first listing request.
    const at = ops.lastIndexOf(OP.GetDeviceInfo);
    expect(ops.slice(at, at + 5)).toEqual([OP.GetDeviceInfo, OP.OpenSession, 0x9801, 0x9801, OP.GetStorageIDs]);
  });

  it('ends a listing whose beforeList never settles when the job is cancelled, and, with no cancel, at the hook’s own bound (Task 203, M4)', async () => {
    await start({ objects: files(1) });
    const hung = (): MakerSteps => ({ name: 'hung', matches: () => true, extraOperations: [], beforeList: () => new Promise<void>(() => undefined) });
    const transport = transportOf({ makers: [hung()] });
    const port = await portOf(transport);

    const abort = new AbortController();
    const cancelled = expect(transport.list(port, abort.signal)).rejects.toThrow('Cancelled');
    await timers.whenArmed(HOOK_TIMEOUT_MS);
    abort.abort();
    await cancelled;
    await vi.waitFor(() => expect(responder.open).toBe(0));

    const bounded = expect(transport.list(port)).rejects.toThrow('beforeList');
    await vi.waitFor(() => expect(timers.pending.filter((ms) => ms === HOOK_TIMEOUT_MS)).toHaveLength(1));
    timers.fire(HOOK_TIMEOUT_MS);
    await bounded;
    await vi.waitFor(() => expect(responder.open).toBe(0));
  });

  it('adds nothing to a transport with no registry', async () => {
    await start({ objects: files(1) });
    const transport = transportOf();
    await transport.list(await portOf(transport));
    expect(responder.seen.some((s) => s.op === 0x9801)).toBe(false);
  });
});
