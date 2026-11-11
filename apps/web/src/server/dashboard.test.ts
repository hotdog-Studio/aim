import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StateSnapshot } from '@aim/core/events';
import { startStubWorker } from '../../test/stub-worker.ts';
import type { StubRoutes, StubWorker } from '../../test/stub-worker.ts';
import { emptyState } from '../hooks/applyEvent.ts';
import { dashboardState, settingsHealth } from './dashboard.ts';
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

describe('settingsHealth (the Settings page: R117 deliveries, SW-A-01 repairs, one request)', () => {
  const phone = { ok: false, error: 'ntfy: HTTP 401 Unauthorized', at: '2026-10-28T09:15:02.000Z' };
  const desk = { ok: true, at: '2026-10-28T09:15:03.000Z' };
  const line = "Destination 'NAS' (folder) was not in use: Invalid input";
  const healthWith = (extra: Record<string, unknown>) => ({ ...emptyState, health: { ...emptyState.health, ...extra } });
  const none = { deliveries: undefined, repairs: [] };

  it("is the worker's last delivery per notifier and its repair lines, from a single /state request", async () => {
    const s = await start({ 'GET /state': () => ({ status: 200, body: healthWith({ notifiers: { phone, desk }, settings_repairs: [line, 'and 3 more'] }) }) });
    expect(await settingsHealth()).toEqual({ deliveries: { phone, desk }, repairs: [line, 'and 3 more'] });
    expect(s.calls.filter((c) => c.path === '/state')).toHaveLength(1);
  });

  it.each([
    { what: 'an empty body', body: undefined },
    { what: 'a list', body: [] },
    { what: 'no health', body: { devices: [] } },
    { what: 'a health that is not an object', body: { health: 'ok' } },
  ])('has nothing to show, so the page still renders, for a malformed /state body: $what', async ({ body }) => {
    await start({ 'GET /state': () => ({ status: 200, body }) });
    expect(await settingsHealth()).toEqual(none);
  });

  it('leaves out only what is malformed: notifiers that are not an object, or repairs that are not a list', async () => {
    await start({ 'GET /state': () => ({ status: 200, body: { health: { notifiers: [phone], settings_repairs: [line] } } }) });
    expect(await settingsHealth()).toEqual({ deliveries: undefined, repairs: [line] });
    await stub?.close();
    stub = undefined;
    await start({ 'GET /state': () => ({ status: 200, body: { health: { notifiers: { phone }, settings_repairs: line } } }) });
    expect(await settingsHealth()).toEqual({ deliveries: { phone }, repairs: [] });
  });

  it('reads a health without repairs (an older worker) as none repaired', async () => {
    await start({ 'GET /state': () => ({ status: 200, body: { health: { notifiers: { desk } } } }) });
    expect(await settingsHealth()).toEqual({ deliveries: { desk }, repairs: [] });
  });

  it('keeps only the entries that are deliveries, and the lines that are text', async () => {
    const entries = { phone, odd: 'x', none: null, noFlag: { at: phone.at }, noTime: { ok: false }, badError: { ok: false, at: phone.at, error: 4 } };
    await start({ 'GET /state': () => ({ status: 200, body: healthWith({ notifiers: entries, settings_repairs: [line, 4, null, { x: 1 }] }) }) });
    expect(await settingsHealth()).toEqual({ deliveries: { phone }, repairs: [line] });
  });

  it('has nothing to show when the worker is down or answers an error', async () => {
    const s = await start({ 'GET /state': () => ({ status: 500, body: { error: 'boom' } }) });
    expect(await settingsHealth()).toEqual(none);
    await s.close();
    expect(await settingsHealth()).toEqual(none);
  });
});
