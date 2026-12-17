import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { jobs, migrateDb, openDb, volumes } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { AimEvent, JobStatus } from '@aim/core/events';
import type { NotifyEvent } from '@aim/core/notifications';
import { Bus } from './bus.ts';
import { ConflictError, NotFoundError } from './errors.ts';
import { DestinationClaims, claimKey, claimedCount } from './exporters/claims.ts';
import { CancelToken, JobQueue, cancelOutcome } from './jobs.ts';
import type { QueuedJob } from './jobs.ts';
import { INTERRUPTED, failUnfinished } from './lifecycle.ts';

interface Deferred {
  job: QueuedJob;
  token: CancelToken;
  resolve: (status: JobStatus) => void;
  reject: (err: unknown) => void;
}

const NOW = new Date('2026-10-25T10:00:00.000Z');

function setup(initialMax = 2) {
  const db: Db = openDb(':memory:');
  migrateDb(db);
  for (const id of ['v1', 'v2', 'v3', 'v4']) db.insert(volumes).values({ id }).run();
  const bus = new Bus();
  const events: AimEvent[] = [];
  bus.on((e) => events.push(e));
  let max = initialMax;
  const started: Deferred[] = [];
  const finished: Array<[number, JobStatus]> = [];
  /** What `onFinished` saw of each job's `stopped`, in the order the jobs ended. */
  const stoppedSeen: Array<[number, boolean | undefined]> = [];
  const notified: NotifyEvent[] = [];
  const queue = new JobQueue({
    db,
    bus,
    maxConcurrent: () => max,
    run: (job, token) =>
      new Promise<JobStatus>((resolve, reject) => {
        started.push({ job, token, resolve, reject });
      }),
    onFinished: (job, status) => {
      finished.push([job.id, status]);
      stoppedSeen.push([job.id, job.stopped]);
      return Promise.resolve();
    },
    notify: (ev) => notified.push(ev),
    now: () => NOW,
  });
  const row = (id: number) => db.select().from(jobs).where(eq(jobs.id, id)).get();
  return { db, bus, events, queue, started, finished, stoppedSeen, notified, row, setMax: (n: number) => (max = n) };
}

/** Lets scheduled picks and promise continuations run. */
const settle = () => new Promise<void>((r) => setImmediate(r));

describe('CancelToken', () => {
  it('is idempotent, first reason wins, aborts the signal and runs listeners', () => {
    const token = new CancelToken();
    const seen: Array<string | undefined> = [];
    token.onCancel((r) => seen.push(r));
    expect(token.cancelled).toBe(false);
    token.cancel('first');
    token.cancel('second');
    expect(token.cancelled).toBe(true);
    expect(token.reason).toBe('first');
    expect(token.signal.aborted).toBe(true);
    expect(token.signal.reason).toBe('first');
    expect(seen).toEqual(['first']);
  });

  it('keeps calling listeners after one throws', () => {
    const token = new CancelToken();
    const seen: string[] = [];
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    token.onCancel(() => {
      throw new Error('listener down');
    });
    token.onCancel((r) => seen.push(r ?? ''));
    token.cancel('Device removed');
    expect(seen).toEqual(['Device removed']);
    expect(quiet).toHaveBeenCalledOnce();
    quiet.mockRestore();
  });

  it('runs a listener added after cancellation immediately', () => {
    const token = new CancelToken();
    token.cancel('late');
    const seen: Array<string | undefined> = [];
    token.onCancel((r) => seen.push(r));
    expect(seen).toEqual(['late']);
  });
});

describe('CancelToken: a soft interruption and a hard cancel', () => {
  it('a hard cancel (the default) aborts both signals: the job and what is in flight', () => {
    const token = new CancelToken();
    expect(token.hardCancelled).toBe(false);
    token.cancel('Device removed');
    expect(token.cancelled).toBe(true);
    expect(token.hardCancelled).toBe(true);
    expect(token.hardSignal.aborted).toBe(true);
  });

  it('an interruption stops the job at its next file and aborts the job signal, but not the hard one: the files in flight land', () => {
    const token = new CancelToken();
    const seen: Array<string | undefined> = [];
    token.onCancel((r) => seen.push(r));
    token.interrupt('interrupted');
    expect(token.cancelled).toBe(true);
    expect(token.reason).toBe('interrupted');
    expect(token.signal.aborted).toBe(true);
    expect(seen).toEqual(['interrupted']);
    expect(token.hardCancelled).toBe(false);
    expect(token.hardSignal.aborted).toBe(false);
  });

  it('a cancel after an interruption hardens it and keeps the first reason', () => {
    const token = new CancelToken();
    token.interrupt('interrupted');
    token.cancel('Cancelled');
    expect(token.reason).toBe('interrupted');
    expect(token.hardCancelled).toBe(true);
    expect(token.hardSignal.aborted).toBe(true);
  });
});

describe('CancelToken.orderlyStop and QueuedJob.stopped (D154)', () => {
  it('is true only for the orderly stop that never became hard', () => {
    const fresh = new CancelToken();
    expect(fresh.orderlyStop).toBe(false);
    const soft = new CancelToken();
    soft.interrupt(INTERRUPTED);
    expect(soft.orderlyStop).toBe(true);
    soft.cancel(); // a person's cancel (or Quit now) after it
    expect(soft.orderlyStop).toBe(false);
    const person = new CancelToken();
    person.cancel();
    expect(person.orderlyStop).toBe(false);
    const pulled = new CancelToken();
    pulled.interrupt('Device removed');
    expect(pulled.orderlyStop).toBe(false);
    const hard = new CancelToken();
    hard.cancel(INTERRUPTED);
    expect(hard.orderlyStop).toBe(false);
  });

  it('the queue marks a job that ended under an orderly stop before it tells the device, and not one that ended any other way', async () => {
    const t = setup(2);
    const stopped = await t.queue.enqueue('v1', 'auto');
    const plain = await t.queue.enqueue('v2', 'auto');
    await settle();
    await t.queue.cancel(stopped, INTERRUPTED, { soft: true });
    t.started[0]?.resolve('success');
    t.started[1]?.resolve('success');
    await t.queue.drain();
    expect(t.stoppedSeen).toEqual([[stopped, true], [plain, false]]);
  });
});

describe('JobQueue: interrupting and hardening the running jobs', () => {
  it('interrupt(): a running job is stopped softly, and hardStop() then ends what is in flight', async () => {
    const t = setup(2);
    const a = await t.queue.enqueue('v1', 'auto');
    await settle();
    await t.queue.cancel(a, INTERRUPTED, { soft: true });
    const token = t.started[0]!.token;
    expect(token).toMatchObject({ cancelled: true, reason: INTERRUPTED, hardCancelled: false });
    t.queue.hardStop(INTERRUPTED);
    expect(token.hardCancelled).toBe(true);
    expect(token.reason).toBe(INTERRUPTED);
    t.started[0]?.resolve('failed');
    await t.queue.drain();
  });

  it('hardStop() gives a job that was never cancelled the reason it is given, never none (which reads as a person\'s cancel)', async () => {
    const t = setup(2);
    await t.queue.enqueue('v1', 'auto');
    await settle();
    t.queue.hardStop(INTERRUPTED);
    const token = t.started[0]!.token;
    expect(token).toMatchObject({ cancelled: true, hardCancelled: true, reason: INTERRUPTED });
    t.started[0]?.resolve('failed');
    await t.queue.drain();
  });

  it('a user cancel of a job running under a soft stop is hard', async () => {
    const t = setup(2);
    const a = await t.queue.enqueue('v1', 'auto');
    await settle();
    await t.queue.cancel(a, INTERRUPTED, { soft: true });
    await t.queue.cancel(a);
    expect(t.started[0]?.token.hardCancelled).toBe(true);
    expect(t.started[0]?.token.reason).toBe(INTERRUPTED);
    t.started[0]?.resolve('failed');
    await t.queue.drain();
  });

  it('a queued job cancelled with { soft: true } ends as it always did: it never ran', async () => {
    const t = setup(1);
    await t.queue.enqueue('v1', 'auto');
    const b = await t.queue.enqueue('v2', 'auto');
    await settle();
    await t.queue.cancel(b, INTERRUPTED, { soft: true });
    expect(t.row(b)).toMatchObject({ status: 'failed', message: INTERRUPTED });
    t.started[0]?.resolve('success');
    await t.queue.drain();
  });
});

describe('JobQueue', () => {
  it('runs up to maxConcurrent jobs and starts the third when one finishes', async () => {
    const t = setup(2);
    const a = await t.queue.enqueue('v1', 'auto');
    const b = await t.queue.enqueue('v2', 'auto');
    const c = await t.queue.enqueue('v3', 'manual');
    await settle();
    expect(t.started.map((s) => s.job.id)).toEqual([a, b]);
    expect(t.queue.queued()).toEqual([c]);
    expect(t.queue.running().map((v) => v.id)).toEqual([a, b]);
    expect(t.row(a)?.status).toBe('running');
    expect(t.row(a)?.started_at).toBe(NOW.toISOString());
    expect(t.row(c)?.status).toBe('queued');

    t.started[0]?.resolve('success');
    await settle();
    expect(t.started.map((s) => s.job.id)).toEqual([a, b, c]);
    expect(t.queue.queued()).toEqual([]);
    t.started[1]?.resolve('success');
    t.started[2]?.resolve('success');
    await t.queue.drain();
    expect(t.queue.running()).toEqual([]);
  });

  it('resolves enqueue before run starts', async () => {
    const t = setup(2);
    const id = await t.queue.enqueue('v1', 'auto');
    expect(t.started).toHaveLength(0);
    expect(t.queue.queued()).toEqual([id]);
    await settle();
    expect(t.started).toHaveLength(1);
  });

  it('stores trigger, exporters and retry_of and emits a queued job event', async () => {
    const t = setup(2);
    const first = await t.queue.enqueue('v1', 'auto');
    const id = await t.queue.enqueue('v2', 'manual', { exporters: ['folder'], retryOf: first });
    const row = t.row(id);
    expect(row?.volume_id).toBe('v2');
    expect(row?.trigger).toBe('manual');
    expect(row?.exporters).toBe(JSON.stringify(['folder']));
    expect(row?.retry_of).toBe(first);
    expect(t.row(first)?.exporters).toBeNull();
    const ev = t.events.find((e) => e.type === 'job' && e.job.id === id);
    expect(ev).toMatchObject({ type: 'job', job: { id, volume_id: 'v2', status: 'queued', phase: 'mounting' } });
    expect(t.queue.view(id)).toMatchObject({
      status: 'queued',
      files_done: 0,
      rate_bps: 0,
      eta_s: null,
      exporters: [],
    });
    expect(t.queue.view(9999)).toBeUndefined();
  });

  it('rejects a second job for a busy volume with ConflictError', async () => {
    const t = setup(1);
    await t.queue.enqueue('v1', 'auto');
    expect(t.queue.isBusy('v1')).toBe(true);
    expect(t.queue.isBusy('v2')).toBe(false);
    await expect(t.queue.enqueue('v1', 'manual')).rejects.toBeInstanceOf(ConflictError);
    await settle();
    await expect(t.queue.enqueue('v1', 'manual')).rejects.toBeInstanceOf(ConflictError);
    t.started[0]?.resolve('success');
    await t.queue.drain();
    expect(t.queue.isBusy('v1')).toBe(false);
    await expect(t.queue.enqueue('v1', 'manual')).resolves.toBeGreaterThan(0);
  });

  it('cancels a queued job: row cancelled, run never called, onFinished cancelled', async () => {
    const t = setup(1);
    const a = await t.queue.enqueue('v1', 'auto');
    const b = await t.queue.enqueue('v2', 'auto');
    await settle();
    await t.queue.cancel(b);
    expect(t.row(b)?.status).toBe('cancelled');
    expect(t.row(b)?.finished_at).toBe(NOW.toISOString());
    expect(t.queue.queued()).toEqual([]);
    expect(t.queue.isBusy('v2')).toBe(false);
    expect(t.finished).toEqual([[b, 'cancelled']]);
    const last = t.events.filter((e) => e.type === 'job' && e.job.id === b).at(-1);
    expect(last).toMatchObject({ job: { status: 'cancelled' } });
    t.started[0]?.resolve('success');
    await t.queue.drain();
    expect(t.started.map((s) => s.job.id)).toEqual([a]);
  });

  it('stopAccepting starts nothing more, refuses enqueue and lets drain finish with jobs still queued', async () => {
    const t = setup(1);
    const a = await t.queue.enqueue('v1', 'auto');
    const b = await t.queue.enqueue('v2', 'auto');
    await settle();
    t.queue.stopAccepting();
    await expect(t.queue.enqueue('v3', 'auto')).rejects.toThrow('Worker is stopping');
    t.started[0]?.resolve('success');
    await t.queue.drain();
    await settle();
    expect(t.started).toHaveLength(1);
    expect(t.row(a)?.status).toBe('running');
    expect(t.row(b)?.status).toBe('queued');
    expect(t.queue.queued()).toEqual([b]);
  });

  it('cancels a running job through its token only', async () => {
    const t = setup(1);
    const a = await t.queue.enqueue('v1', 'auto');
    await settle();
    await t.queue.cancel(a);
    const token = t.started[0]?.token;
    expect(token?.cancelled).toBe(true);
    expect(token?.reason).toBe('Cancelled');
    expect(t.row(a)?.status).toBe('running');
    expect(t.finished).toEqual([]);
    t.started[0]?.resolve('cancelled');
    await t.queue.drain();
    expect(t.finished).toEqual([[a, 'cancelled']]);
  });

  it('cancel on a finished job is a ConflictError and an unknown id a NotFoundError', async () => {
    const t = setup(1);
    const a = await t.queue.enqueue('v1', 'auto');
    await settle();
    t.started[0]?.resolve('success');
    await t.queue.drain();
    await expect(t.queue.cancel(a)).rejects.toBeInstanceOf(ConflictError);
    await expect(t.queue.cancel(4242)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('calls onFinished with the status run returned and emits a terminal job event', async () => {
    const t = setup(1);
    const a = await t.queue.enqueue('v1', 'auto');
    await settle();
    t.queue.updateView(a, { files_total: 3 });
    t.started[0]?.resolve('partial');
    await t.queue.drain();
    expect(t.finished).toEqual([[a, 'partial']]);
    const last = t.events.filter((e) => e.type === 'job' && e.job.id === a).at(-1);
    expect(last).toMatchObject({ job: { id: a, status: 'partial', files_total: 3 } });
    expect(t.queue.view(a)).toBeUndefined();
  });

  it('abandon forgets the view but waits for the run', async () => {
    const t = setup(1);
    const a = await t.queue.enqueue('v1', 'auto');
    await settle();
    const before = t.events.length;
    t.queue.abandon([a]);
    expect(t.queue.view(a)).toBeUndefined();
    expect(t.queue.running()).toEqual([]);
    expect(t.queue.isBusy('v1')).toBe(true);
    let drained = false;
    const draining = t.queue.drain().then(() => {
      drained = true;
    });
    await settle();
    expect(drained).toBe(false);

    t.queue.updateView(a, { files_done: 1 });
    t.started[0]?.resolve('failed');
    await draining;
    expect(t.finished).toEqual([[a, 'failed']]);
    expect(t.queue.isBusy('v1')).toBe(false);
    // Its own end streams nothing: no progress frame, no second terminal frame.
    expect(t.events.slice(before).filter((e) => e.type === 'job' && e.job.id === a)).toEqual([]);
  });

  it('leaves the row and the notifications of an abandoned job whose run then rejects (R224)', async () => {
    const t = setup(1);
    const a = await t.queue.enqueue('v1', 'auto');
    await settle();
    // What a forced shutdown does: the token is cancelled, then failRunning ends the row and abandons it.
    t.started[0]?.token.cancel(INTERRUPTED);
    failUnfinished(t.db, INTERRUPTED, new Date('2026-10-25T09:59:00.000Z'), [a]);
    const ended = t.row(a);
    t.queue.abandon([a]);

    t.started[0]?.reject(new Error('session closed'));
    await t.queue.drain();
    expect(t.row(a)).toEqual(ended);
    expect(t.notified).toEqual([]);
    expect(t.finished).toEqual([[a, 'failed']]);
  });

  it('raising maxConcurrent lets the next pick start more jobs', async () => {
    const t = setup(1);
    await t.queue.enqueue('v1', 'auto');
    await t.queue.enqueue('v2', 'auto');
    await t.queue.enqueue('v3', 'auto');
    await t.queue.enqueue('v4', 'auto');
    await settle();
    expect(t.started).toHaveLength(1);
    t.setMax(3);
    t.started[0]?.resolve('success');
    await settle();
    expect(t.started).toHaveLength(4);
    expect(t.queue.running()).toHaveLength(3);
  });

  it('updateView merges into the live view and emits progress', async () => {
    const t = setup(1);
    const a = await t.queue.enqueue('v1', 'auto');
    await settle();
    t.queue.updateView(a, { phase: 'copying', files_done: 2, current_file: 'IMG_1.CR3' });
    expect(t.queue.view(a)).toMatchObject({ status: 'running', phase: 'copying', files_done: 2 });
    const last = t.events.at(-1);
    expect(last).toMatchObject({ type: 'job', job: { id: a, phase: 'copying', current_file: 'IMG_1.CR3' } });
    t.queue.updateView(9999, { files_done: 1 });
    t.started[0]?.resolve('success');
    await t.queue.drain();
  });

  it('updateView removes a key patched to undefined, so the next frame does not carry it (R248c)', async () => {
    const t = setup(1);
    const a = await t.queue.enqueue('v1', 'auto');
    await settle();
    t.queue.updateView(a, { waiting: { reason: 'browser', gives_up_at: '2026-10-25T10:30:00.000Z' } });
    expect(t.events.at(-1)).toMatchObject({ type: 'job', job: { id: a, waiting: { reason: 'browser' } } });
    const frames = t.events.length;

    t.queue.updateView(a, { waiting: undefined });
    expect(Object.keys(t.queue.view(a) ?? {})).not.toContain('waiting');
    // The bus sends the throttled frame on its trailing edge.
    await vi.waitFor(() => expect(t.events).toHaveLength(frames + 1), { timeout: 2000 });
    const last = t.events.at(-1);
    expect(last).toMatchObject({ type: 'job', job: { id: a } });
    expect(last?.type === 'job' ? Object.keys(last.job) : undefined).not.toContain('waiting');
    t.started[0]?.resolve('success');
    await t.queue.drain();
  });

  it('marks the row failed when run rejects, and the next job still runs', async () => {
    const t = setup(1);
    const a = await t.queue.enqueue('v1', 'auto');
    const b = await t.queue.enqueue('v2', 'auto');
    await settle();
    t.started[0]?.reject(new Error('disk on fire'));
    await settle();
    expect(t.row(a)?.status).toBe('failed');
    expect(t.row(a)?.message).toBe('disk on fire');
    expect(t.row(a)?.finished_at).toBe(NOW.toISOString());
    expect(t.finished).toEqual([[a, 'failed']]);
    expect(t.events.some((e) => e.type === 'log' && e.job_id === a && e.level === 'error')).toBe(true);
    expect(t.started.map((s) => s.job.id)).toEqual([a, b]);
    t.started[1]?.resolve('success');
    await t.queue.drain();
  });

  it('does not throw when onFinished rejects', async () => {
    const db: Db = openDb(':memory:');
    migrateDb(db);
    db.insert(volumes).values({ id: 'v1' }).run();
    db.insert(volumes).values({ id: 'v2' }).run();
    const bus = new Bus();
    const events: AimEvent[] = [];
    bus.on((e) => events.push(e));
    const ran: number[] = [];
    const queue = new JobQueue({
      db,
      bus,
      maxConcurrent: () => 1,
      run: (job) => {
        ran.push(job.id);
        return Promise.resolve('success');
      },
      onFinished: () => Promise.reject(new Error('notify down')),
    });
    await queue.enqueue('v1', 'auto');
    await queue.enqueue('v2', 'auto');
    await queue.drain();
    expect(ran).toHaveLength(2);
    expect(events.some((e) => e.type === 'log' && e.level === 'error' && e.line.includes('notify down'))).toBe(true);
  });
});

describe('cancelOutcome (R6)', () => {
  it('is cancelled for a user cancel and failed with the reason otherwise', () => {
    expect(cancelOutcome('Cancelled')).toEqual({ status: 'cancelled', message: 'Cancelled' });
    expect(cancelOutcome(undefined)).toEqual({ status: 'cancelled', message: 'Cancelled' });
    expect(cancelOutcome('Device removed')).toEqual({ status: 'failed', message: 'Device removed' });
    expect(cancelOutcome('interrupted')).toEqual({ status: 'failed', message: 'interrupted' });
  });
});

describe('JobQueue cancel reasons and safety net', () => {
  it('fails a queued job cancelled for another reason, with that reason as the message', async () => {
    const t = setup(1);
    await t.queue.enqueue('v1', 'auto');
    const b = await t.queue.enqueue('v2', 'auto');
    await settle();
    await t.queue.cancel(b, 'Device removed');
    expect(t.row(b)).toMatchObject({ status: 'failed', message: 'Device removed', finished_at: NOW.toISOString() });
    expect(t.finished).toEqual([[b, 'failed']]);
    const last = t.events.filter((e) => e.type === 'job' && e.job.id === b).at(-1);
    expect(last).toMatchObject({ job: { status: 'failed' } });
    t.started[0]?.resolve('success');
    await t.queue.drain();
  });

  it('records a user cancel of a queued job with the message Cancelled', async () => {
    const t = setup(1);
    await t.queue.enqueue('v1', 'auto');
    const b = await t.queue.enqueue('v2', 'auto');
    await settle();
    await t.queue.cancel(b);
    expect(t.row(b)).toMatchObject({ status: 'cancelled', message: 'Cancelled' });
    t.started[0]?.resolve('success');
    await t.queue.drain();
  });

  it('passes the reason to a running job token', async () => {
    const t = setup(1);
    const a = await t.queue.enqueue('v1', 'auto');
    await settle();
    await t.queue.cancel(a, 'Device removed');
    expect(t.started[0]?.token.reason).toBe('Device removed');
    t.started[0]?.resolve('failed');
    await t.queue.drain();
  });

  it('writes the cancel outcome, not a bare failure, when a cancelled run rejects', async () => {
    const t = setup(2);
    const a = await t.queue.enqueue('v1', 'auto');
    const b = await t.queue.enqueue('v2', 'auto');
    await settle();
    await t.queue.cancel(a, 'Device removed');
    await t.queue.cancel(b);
    t.started[0]?.reject(new Error('read failed'));
    t.started[1]?.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    await t.queue.drain();
    expect(t.row(a)).toMatchObject({ status: 'failed', message: 'Device removed' });
    expect(t.row(b)).toMatchObject({ status: 'cancelled', message: 'Cancelled' });
    expect(t.finished).toEqual(expect.arrayContaining([[a, 'failed'], [b, 'cancelled']]));
  });

  it('sends job.problem with the message for a job failed by a rejecting run or by a pulled card while queued', async () => {
    const t = setup(1);
    const a = await t.queue.enqueue('v1', 'auto');
    const b = await t.queue.enqueue('v2', 'auto');
    await settle();
    await t.queue.cancel(b, 'Device removed');
    t.started[0]?.reject(new Error('disk on fire'));
    await t.queue.drain();

    expect(t.notified.map((ev) => [ev.name, ev.message, ev.job?.id, ev.job?.status, ev.volume?.id])).toEqual([
      ['job.problem', 'Device removed', b, 'failed', 'v2'],
      ['job.problem', 'disk on fire', a, 'failed', 'v1'],
    ]);
    expect(t.notified.every((ev) => ev.at === NOW.toISOString() && ev.job !== undefined && !('settings_snapshot' in ev.job))).toBe(true);
  });

  it('sends nothing for a cancelled job, and nothing of its own when the run ends normally', async () => {
    const t = setup(1);
    const a = await t.queue.enqueue('v1', 'auto');
    const b = await t.queue.enqueue('v2', 'auto');
    const c = await t.queue.enqueue('v3', 'auto');
    await settle();
    await t.queue.cancel(b);
    await t.queue.cancel(a);
    t.started[0]?.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    await settle();
    t.started[1]?.resolve('failed');
    await t.queue.drain();

    expect(t.row(a)).toMatchObject({ status: 'cancelled' });
    expect(t.row(b)).toMatchObject({ status: 'cancelled' });
    expect(t.finished).toContainEqual([c, 'failed']);
    expect(t.notified).toEqual([]);
  });

  it('logs a notify hook that throws and still finishes the job', async () => {
    const db: Db = openDb(':memory:');
    migrateDb(db);
    db.insert(volumes).values({ id: 'v1' }).run();
    const bus = new Bus();
    const events: AimEvent[] = [];
    bus.on((e) => events.push(e));
    const queue = new JobQueue({
      db,
      bus,
      maxConcurrent: () => 1,
      run: () => Promise.reject(new Error('boom')),
      onFinished: () => Promise.resolve(),
      notify: () => {
        throw new Error('queue full');
      },
    });
    const id = await queue.enqueue('v1', 'auto');
    await queue.drain();
    expect(db.select().from(jobs).where(eq(jobs.id, id)).get()).toMatchObject({ status: 'failed', message: 'boom' });
    expect(events.some((e) => e.type === 'log' && e.level === 'warn' && e.line === 'Notification failed: queue full')).toBe(true);
  });

  it('is no longer busy for the volume when the terminal event is delivered', async () => {
    const t = setup(1);
    const a = await t.queue.enqueue('v1', 'auto');
    await settle();
    const busyAtTerminal: boolean[] = [];
    t.bus.on((e) => {
      if (e.type === 'job' && e.job.id === a && e.job.status === 'success') busyAtTerminal.push(t.queue.isBusy('v1'));
    });
    t.started[0]?.resolve('success');
    await t.queue.drain();
    expect(busyAtTerminal).toEqual([false]);
  });

  it('runs one job at a time and logs when maxConcurrent throws', async () => {
    const db: Db = openDb(':memory:');
    migrateDb(db);
    db.insert(volumes).values({ id: 'v1' }).run();
    db.insert(volumes).values({ id: 'v2' }).run();
    const bus = new Bus();
    const events: AimEvent[] = [];
    bus.on((e) => events.push(e));
    const started: Array<() => void> = [];
    const queue = new JobQueue({
      db,
      bus,
      maxConcurrent: () => {
        throw new Error('settings unreadable');
      },
      run: () =>
        new Promise<JobStatus>((resolve) => {
          started.push(() => resolve('success'));
        }),
      onFinished: () => Promise.resolve(),
    });
    await queue.enqueue('v1', 'auto');
    await queue.enqueue('v2', 'auto');
    await settle();
    expect(started).toHaveLength(1);
    expect(events.some((e) => e.type === 'log' && e.line.includes('settings unreadable'))).toBe(true);
    started[0]?.();
    await settle();
    expect(started).toHaveLength(2);
    started[1]?.();
    await queue.drain();
  });
});

describe('JobQueue holds the destinations a job claims until the job has ended (R791)', () => {
  const DEST = path.join(tmpdir(), 'aim-r791', '2026', 'IMG_0001.JPG');

  type Ending = 'success' | 'failed' | 'cancelled' | 'a rejected run' | 'a failing onFinished';

  /**
   * One job whose run claims `DEST` as an exporter does and ends its export (`release()`), then ends as `ending` says. Resolves with
   * whether another job saw `DEST` held at the job's end hook (`onFinished`, where the after-import step runs) and once it has ended.
   */
  async function oneJob(ending: Ending): Promise<{ atStep: boolean; after: boolean; left: number }> {
    const db: Db = openDb(':memory:');
    migrateDb(db);
    db.insert(volumes).values({ id: 'v1' }).run();
    const other = new DestinationClaims(claimKey, new AbortController().signal);
    let atStep = false;
    let cancel: () => Promise<void> = () => Promise.resolve();
    const queue = new JobQueue({
      db,
      bus: new Bus(),
      maxConcurrent: () => 1,
      run: async (_job, token) => {
        const claims = new DestinationClaims(claimKey, token.signal);
        claims.tryClaim(DEST);
        claims.release();
        if (ending === 'cancelled') await cancel();
        if (ending === 'a rejected run') throw new Error('disk on fire');
        return ending === 'failed' || ending === 'cancelled' ? ending : 'success';
      },
      onFinished: async () => {
        atStep = other.isClaimed(DEST);
        if (ending === 'a failing onFinished') throw new Error('step down');
      },
    });
    const id = await queue.enqueue('v1', 'auto');
    cancel = () => queue.cancel(id);
    await queue.drain();
    return { atStep, after: other.isClaimed(DEST), left: claimedCount() };
  }

  it.each<Ending>(['success', 'failed', 'cancelled', 'a rejected run', 'a failing onFinished'])(
    'keeps the claim through the job end hook and gives it back after %s',
    async (ending) => {
      expect(await oneJob(ending)).toEqual({ atStep: true, after: false, left: 0 });
    },
  );
});
