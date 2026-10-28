import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StateSnapshot } from '@aim/core/events';
import { startStubWorker } from '../../test/stub-worker.ts';
import type { StubRoutes, StubWorker } from '../../test/stub-worker.ts';
import { emptyState } from '../hooks/applyEvent.ts';
import { dashboardState } from './dashboard.ts';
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
