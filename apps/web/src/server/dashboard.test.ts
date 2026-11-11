import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StateSnapshot } from '@aim/core/events';
import { startStubWorker } from '../../test/stub-worker.ts';
import type { StubRoutes, StubWorker } from '../../test/stub-worker.ts';
import { emptyState } from '../hooks/applyEvent.ts';
import { dashboardState, notifierHealth, settingsHealth, settingsRepairs } from './dashboard.ts';
import { resetWorkerClientForTests, workerToken } from './worker-client.ts';

let stub: StubWorker | undefined;

async function start(routes: StubRoutes): Promise<StubWorker> {
  stub = await startStubWorker(routes);
  vi.stubEnv('AIM_WORKER_URL', stub.url);
  vi.stubEnv('AIM_CONFIG_DIR', stub.configDir);
  return stub;
}

const live: StateSnapshot = { ...emptyState, paused: true, queue: [4] };
const down = { state: emptyState, serviceOk: false };

beforeEach(() => {
  resetWorkerClientForTests();
});

afterEach(async () => {
  await stub?.close();
  stub = undefined;
  resetWorkerClientForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('dashboardState', () => {
  it("is the worker's state when it answers", async () => {
    await start({ 'GET /state': () => ({ status: 200, body: live }) });
    expect(await dashboardState()).toEqual({ state: live, serviceOk: true });
  });

  it('is the empty state, service down, when the worker refuses the connection', async () => {
    const s = await start({});
    await workerToken(); // cached, so the closed port is what fails
    await s.close();
    expect(await dashboardState()).toEqual(down);
  });

  it.each([500, 503])('is the empty state, service down, when the worker answers %i', async (status) => {
    await start({ 'GET /state': () => ({ status, body: { error: 'boom' } }) });
    expect(await dashboardState()).toEqual(down);
  });

  it("is the empty state, service down, when the worker rejects the web's token", async () => {
    const s = await start({ 'GET /state': () => ({ status: 401, body: { error: 'unauthorized' } }) });
    expect(await dashboardState()).toEqual(down);
    expect(s.calls).toHaveLength(2); // the client re-read the token once before giving up
  });

  it('lets any other failure through', async () => {
    await start({});
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected'));
    await expect(dashboardState()).rejects.toThrow('unexpected');
  });
});

describe('notifierHealth (the Settings page, R117)', () => {
  const phone = { ok: false, error: 'ntfy: HTTP 401 Unauthorized', at: '2026-10-28T09:15:02.000Z' };
  const desk = { ok: true, at: '2026-10-28T09:15:03.000Z' };
  const stateWith = (notifiers: unknown) => ({ ...emptyState, health: { ...emptyState.health, notifiers } });

  it("is the worker's last delivery per notifier", async () => {
    await start({ 'GET /state': () => ({ status: 200, body: stateWith({ phone, desk }) }) });
    expect(await notifierHealth()).toEqual({ phone, desk });
  });

  it.each([
    { what: 'an empty body', body: undefined },
    { what: 'a list', body: [] },
    { what: 'no health', body: { devices: [] } },
    { what: 'a health that is not an object', body: { health: 'ok' } },
    { what: 'notifiers that are not an object', body: { health: { notifiers: [phone] } } },
  ])('is undefined, so the page still renders, for a malformed /state body: $what', async ({ body }) => {
    await start({ 'GET /state': () => ({ status: 200, body }) });
    expect(await notifierHealth()).toBeUndefined();
  });

  it('keeps only the entries that are deliveries', async () => {
    const entries = { phone, odd: 'x', none: null, noFlag: { at: phone.at }, noTime: { ok: false }, badError: { ok: false, at: phone.at, error: 4 } };
    await start({ 'GET /state': () => ({ status: 200, body: stateWith(entries) }) });
    expect(await notifierHealth()).toEqual({ phone });
  });

  it('is undefined when the worker is down or answers an error', async () => {
    const s = await start({ 'GET /state': () => ({ status: 500, body: { error: 'boom' } }) });
    expect(await notifierHealth()).toBeUndefined();
    await s.close();
    expect(await notifierHealth()).toBeUndefined();
  });
});

describe('settingsRepairs (the Settings page, SW-A-01)', () => {
  const stateWith = (settings_repairs: unknown) => ({ ...emptyState, health: { ...emptyState.health, settings_repairs } });
  const line = 'exporters[0]: Invalid input; this one is not in use';

  it("is the worker's repair lines", async () => {
    await start({ 'GET /state': () => ({ status: 200, body: stateWith([line, 'and 3 more']) }) });
    expect(await settingsRepairs()).toEqual([line, 'and 3 more']);
  });

  it.each([
    { what: 'an empty body', body: undefined },
    { what: 'no health', body: { devices: [] } },
    { what: 'a health without them (an older worker)', body: { health: { notifiers: {} } } },
    { what: 'repairs that are not a list', body: { health: { settings_repairs: line } } },
  ])('is empty, so the page still renders, for a malformed /state body: $what', async ({ body }) => {
    await start({ 'GET /state': () => ({ status: 200, body }) });
    expect(await settingsRepairs()).toEqual([]);
  });

  it('keeps only the lines that are text', async () => {
    await start({ 'GET /state': () => ({ status: 200, body: stateWith([line, 4, null, { x: 1 }]) }) });
    expect(await settingsRepairs()).toEqual([line]);
  });

  it('is empty when the worker is down or answers an error', async () => {
    const s = await start({ 'GET /state': () => ({ status: 500, body: { error: 'boom' } }) });
    expect(await settingsRepairs()).toEqual([]);
    await s.close();
    expect(await settingsRepairs()).toEqual([]);
  });
});

describe('settingsHealth (the Settings page, one request)', () => {
  it('reads the deliveries and the repairs from a single /state request', async () => {
    const phone = { ok: true, at: '2026-10-28T09:15:02.000Z' };
    const s = await start({ 'GET /state': () => ({ status: 200, body: { ...emptyState, health: { ...emptyState.health, notifiers: { phone }, settings_repairs: ['a'] } } }) });
    expect(await settingsHealth()).toEqual({ deliveries: { phone }, repairs: ['a'] });
    expect(s.calls.filter((c) => c.path === '/state')).toHaveLength(1);
  });

  it('is nothing to show when the worker is down', async () => {
    const s = await start({ 'GET /state': () => ({ status: 500, body: { error: 'boom' } }) });
    await s.close();
    expect(await settingsHealth()).toEqual({ deliveries: undefined, repairs: [] });
  });
});
