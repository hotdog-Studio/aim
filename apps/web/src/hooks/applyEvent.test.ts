import { describe, expect, it } from 'vitest';
import type { DeviceView, JobView, StateSnapshot } from '@aim/core/events';
import { applyEvent, departedJobs, emptyState, liveJobIds, parseFrame } from './applyEvent.ts';

const device = (id: string, extra: Partial<DeviceView> = {}): DeviceView => ({ id, state: 'waiting', sourceKind: 'fake', hasRules: true, ...extra });
const job = (id: number, extra: Partial<JobView> = {}): JobView => ({
  id, volume_id: 'v', status: 'running', phase: 'copying', files_done: 0, files_total: 1,
  bytes_done: 0, bytes_total: 1, rate_bps: 0, eta_s: null, exporters: [], ...extra,
});
const base = (o: Partial<StateSnapshot> = {}): StateSnapshot => ({ ...emptyState, ...o });

describe('applyEvent', () => {
  it('upserts a device by id, appending a new one and replacing in place', () => {
    const s1 = applyEvent(base({ devices: [device('a'), device('b')] }), { type: 'device', device: device('a', { state: 'done' }) });
    expect(s1.devices.map((d) => [d.id, d.state])).toEqual([['a', 'done'], ['b', 'waiting']]);
    const s2 = applyEvent(s1, { type: 'device', device: device('c') });
    expect(s2.devices.map((d) => d.id)).toEqual(['a', 'b', 'c']);
  });

  it('drops a device on device_removed', () => {
    const s = applyEvent(base({ devices: [device('a'), device('b')] }), { type: 'device_removed', id: 'a' });
    expect(s.devices.map((d) => d.id)).toEqual(['b']);
  });

  it('replaces a running job by id and appends an unknown one', () => {
    const s1 = applyEvent(base({ jobs: [job(1), job(2)] }), { type: 'job', job: job(1, { files_done: 5 }) });
    expect(s1.jobs.map((j) => [j.id, j.files_done])).toEqual([[1, 5], [2, 0]]);
    expect(applyEvent(s1, { type: 'job', job: job(3) }).jobs.map((j) => j.id)).toEqual([1, 2, 3]);
  });

  it.each(['success', 'partial', 'failed', 'cancelled'] as const)('drops a %s job and its queue entry', (status) => {
    const s = applyEvent(base({ jobs: [job(1), job(2)], queue: [1, 2] }), { type: 'job', job: job(1, { status }) });
    expect(s.jobs.map((j) => j.id)).toEqual([2]);
    expect(s.queue).toEqual([2]);
  });

  it('replaces everything on state', () => {
    const next = base({ paused: true, queue: [9] });
    expect(applyEvent(base({ devices: [device('a')] }), { type: 'state', state: next })).toBe(next);
  });

  it('ignores log events', () => {
    const s = base({ devices: [device('a')] });
    expect(applyEvent(s, { type: 'log', job_id: 1, ts: 't', level: 'info', line: 'x' })).toBe(s);
  });

  it('never mutates its input', () => {
    const s = base({ devices: [device('a')], jobs: [job(1)], queue: [1] });
    const copy = structuredClone(s);
    applyEvent(s, { type: 'device', device: device('a', { state: 'done' }) });
    applyEvent(s, { type: 'device_removed', id: 'a' });
    applyEvent(s, { type: 'job', job: job(1, { status: 'success' }) });
    expect(s).toEqual(copy);
  });
});

describe('jobs leaving the live set', () => {
  it('counts the running and the queued jobs as live', () => {
    expect([...liveJobIds(base({ jobs: [job(7)], queue: [8, 9] }))]).toEqual([7, 8, 9]);
    expect([...liveJobIds(base({ jobs: [job(7, { status: 'queued' })], queue: [7] }))]).toEqual([7]);
    expect(liveJobIds(emptyState).size).toBe(0);
  });

  it('names each job that a newer set no longer has; a job that starts running stays', () => {
    expect(departedJobs(new Set([7, 8, 9]), new Set([8, 10]))).toEqual([7, 9]);
    expect(departedJobs(new Set([8, 9]), liveJobIds(base({ jobs: [job(8)], queue: [9] })))).toEqual([]);
    expect(departedJobs(new Set(), new Set([1]))).toEqual([]);
  });
});

describe('parseFrame', () => {
  it('reads a frame of a known event type', () => {
    expect(parseFrame('{"type":"device_removed","id":"a"}')).toEqual({ type: 'device_removed', id: 'a' });
    const state = base({ paused: true });
    expect(parseFrame(JSON.stringify({ type: 'state', state }))).toEqual({ type: 'state', state });
  });

  it.each(['', 'not json', '{"type":', 'null', '42', '"state"', '[]', '{}', '{"type":"bogus"}', '{"type":7}'])(
    'skips the malformed or unknown frame %j',
    (data) => {
      expect(parseFrame(data)).toBeUndefined();
    },
  );
});
