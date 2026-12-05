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
  const none = { deliveries: undefined, repairs: [], tools: [], toolsChecked: true };

  it("is the worker's last delivery per notifier and its repair lines, from a single /state request", async () => {
    const s = await start({ 'GET /state': () => ({ status: 200, body: healthWith({ notifiers: { phone, desk }, settings_repairs: [line, 'and 3 more'] }) }) });
    expect(await settingsHealth()).toEqual({ deliveries: { phone, desk }, repairs: [line, 'and 3 more'], tools: [], toolsChecked: false });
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
    expect(await settingsHealth()).toEqual({ deliveries: undefined, repairs: [line], tools: [], toolsChecked: true });
    await stub?.close();
    stub = undefined;
    await start({ 'GET /state': () => ({ status: 200, body: { health: { notifiers: { phone }, settings_repairs: line } } }) });
    expect(await settingsHealth()).toEqual({ deliveries: { phone }, repairs: [], tools: [], toolsChecked: true });
  });

  it('reads a health without repairs (an older worker) as none repaired', async () => {
    await start({ 'GET /state': () => ({ status: 200, body: { health: { notifiers: { desk } } } }) });
    expect(await settingsHealth()).toEqual({ deliveries: { desk }, repairs: [], tools: [], toolsChecked: true });
  });

  it('keeps only the entries that are deliveries, and the lines that are text', async () => {
    const entries = { phone, odd: 'x', none: null, noFlag: { at: phone.at }, noTime: { ok: false }, badError: { ok: false, at: phone.at, error: 4 } };
    await start({ 'GET /state': () => ({ status: 200, body: healthWith({ notifiers: entries, settings_repairs: [line, 4, null, { x: 1 }] }) }) });
    expect(await settingsHealth()).toEqual({ deliveries: { phone }, repairs: [line], tools: [], toolsChecked: false });
  });

  it('carries the tools report, and leaves out an entry that is not a tool (Task 190)', async () => {
    const ffmpeg = { name: 'ffmpeg', found: true, path: '/usr/bin/ffmpeg', neededBy: [{ kind: 'core', typeId: 'thumbnails', enabled: true }] };
    const shim = { name: 'immich', found: false, path: 'C:\\npm\\immich.cmd', problem: 'cmd-shim', neededBy: [] };
    const odd = [ffmpeg, 'x', null, { name: 'noFound', neededBy: [] }, { name: 'badNeeded', found: false, neededBy: 'x' }, { name: 'badEntry', found: false, neededBy: [{ kind: 'nope', typeId: 'a', enabled: true }] }, shim];
    const first = await start({ 'GET /state': () => ({ status: 200, body: healthWith({ tools: odd }) }) });
    expect(await settingsHealth()).toMatchObject({ tools: [ffmpeg, shim] });
    const runs = { name: 'immich', found: true, path: 'C:\\npm\\immich.cmd', runs: 'C:\\npm\\node_modules\\@immich\\cli\\bin\\immich', neededBy: [] };
    const bad = { ...runs, name: 'bad', runs: 4 };
    await first.close();
    const through = await start({ 'GET /state': () => ({ status: 200, body: healthWith({ tools: [runs, bad] }) }) });
    expect((await settingsHealth()).tools).toEqual([runs]);
    await through.close();
    const unavailable = { name: 'lsblk', found: false, unavailable: true, neededBy: [{ kind: 'source', typeId: 'block', enabled: true }] };
    const second = await start({ 'GET /state': () => ({ status: 200, body: healthWith({ tools: [unavailable, { ...unavailable, name: 'x', unavailable: false }, { ...unavailable, name: 'y', unavailable: 'yes' }] }) }) });
    expect((await settingsHealth()).tools).toEqual([unavailable]);
    await second.close();
    await start({ 'GET /state': () => ({ status: 200, body: healthWith({ tools: 'ffmpeg' }) }) });
    expect((await settingsHealth()).tools).toEqual([]);
  });

  it('leaves out a tool whose bundled or fetchable flag is not the true the worker sets', async () => {
    const tool = { name: 'rclone', found: false, neededBy: [{ kind: 'exporter', typeId: 'rclone', enabled: true }] };
    const flagged = [
      { ...tool, name: 'a', fetchable: true },
      { ...tool, name: 'b', bundled: true, found: true },
    ];
    const odd = ['bundled', 'fetchable'].flatMap((flag) => [{ ...tool, name: `${flag}-false`, [flag]: false }, { ...tool, name: `${flag}-text`, [flag]: 'yes' }]);
    await start({ 'GET /state': () => ({ status: 200, body: healthWith({ tools: [...flagged, ...odd] }) }) });
    expect((await settingsHealth()).tools).toEqual(flagged);
  });

  it('keeps the install text a worker sends, and leaves out a tool whose install is not text', async () => {
    const tool = { name: 'gphoto2', found: false, neededBy: [{ kind: 'source', typeId: 'ptp', enabled: true }] };
    const text = { ...tool, install: 'sudo apt install gphoto2' };
    await start({ 'GET /state': () => ({ status: 200, body: healthWith({ tools: [text, { ...tool, name: 'a', install: 4 }, { ...tool, name: 'b', install: null }] }) }) });
    expect((await settingsHealth()).tools).toEqual([text]);
  });

  it('reads tools_checked: false as a report not made yet; true, or no word of it, as made', async () => {
    const s = await start({ 'GET /state': () => ({ status: 200, body: healthWith({ tools: [], tools_checked: false }) }) });
    expect(await settingsHealth()).toMatchObject({ tools: [], toolsChecked: false });
    await s.close();
    const made = await start({ 'GET /state': () => ({ status: 200, body: healthWith({ tools: [], tools_checked: true }) }) });
    expect((await settingsHealth()).toolsChecked).toBe(true);
    await made.close();
    await start({ 'GET /state': () => ({ status: 200, body: healthWith({ tools: [], tools_checked: 'no' }) }) });
    expect((await settingsHealth()).toolsChecked).toBe(true);
  });

  it('carries why the tools report failed, only while none has been made and only as text', async () => {
    const failed = await start({ 'GET /state': () => ({ status: 200, body: healthWith({ tools: [], tools_checked: false, tools_error: 'lookup failed' }) }) });
    expect(await settingsHealth()).toMatchObject({ toolsChecked: false, toolsError: 'lookup failed' });
    await failed.close();
    const made = await start({ 'GET /state': () => ({ status: 200, body: healthWith({ tools: [], tools_checked: true, tools_error: 'stale' }) }) });
    expect((await settingsHealth()).toolsError).toBeUndefined();
    await made.close();
    await start({ 'GET /state': () => ({ status: 200, body: healthWith({ tools: [], tools_checked: false, tools_error: 4 }) }) });
    expect((await settingsHealth()).toolsError).toBeUndefined();
  });

  it('keeps the shipped flag a worker sends, and leaves out a tool whose flag is not the true it sets', async () => {
    const tool = { name: 'rclone', found: false, neededBy: [{ kind: 'exporter', typeId: 'rclone', enabled: true }] };
    const shipped = { ...tool, shipped: true };
    await start({ 'GET /state': () => ({ status: 200, body: healthWith({ tools: [shipped, { ...tool, name: 'a', shipped: false }, { ...tool, name: 'b', shipped: 'yes' }] }) }) });
    expect((await settingsHealth()).tools).toEqual([shipped]);
  });

  it('keeps the left_out flag and a conditional need a worker sends, and leaves out a tool whose flag is not the true it sets', async () => {
    const tool = { name: 'rclone', found: false, neededBy: [{ kind: 'exporter', typeId: 'restic', enabled: false, conditional: true }] };
    const left = { ...tool, left_out: true, left_out_item: 'rclone' };
    await start({
      'GET /state': () => ({
        status: 200,
        body: healthWith({ tools: [left, { ...tool, name: 'a', left_out: false }, { ...tool, name: 'b', left_out: 'yes' }, { ...tool, name: 'd', left_out: true, left_out_item: 4 }, { ...tool, name: 'c', neededBy: [{ kind: 'exporter', typeId: 'restic', enabled: false, conditional: 'yes' }] }] }),
      }),
    });
    expect((await settingsHealth()).tools).toEqual([left]);
  });

  it('has nothing to show when the worker is down or answers an error', async () => {
    const s = await start({ 'GET /state': () => ({ status: 500, body: { error: 'boom' } }) });
    expect(await settingsHealth()).toEqual(none);
    await s.close();
    expect(await settingsHealth()).toEqual(none);
  });
});
