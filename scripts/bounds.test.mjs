// Tests for scripts/bounds.mjs (task w3clip): the bounds of the smokes' waits and tools, and the words a bound that ran out is reported in.
// Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import process from 'node:process';
import { setTimeout } from 'node:timers';
import { promisify } from 'node:util';
import { describe, it } from 'node:test';
import { SMOKE_BOUNDS, boundError, timedOutRequest, until } from './bounds.mjs';

const { AbortSignal } = globalThis;

describe('boundError', () => {
  it('names the bound for a program Node ended at its timeout, keeping what Node said as the cause', async () => {
    const error = await promisify(execFile)(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { timeout: 300, windowsHide: true }).then(
      () => undefined,
      (e) => e,
    );
    const named = boundError(error, 'docker run aim ffmpeg did not finish', 300);
    assert.match(named.message, /^docker run aim ffmpeg did not finish within 0\.3 s \(the machine may be slow\): Command failed: /);
    assert.equal(named.cause, error);
  });

  it('says nothing for any other failure: a non-zero exit, a full buffer, something that is not an error', () => {
    assert.equal(boundError(Object.assign(new Error('x'), { killed: false, code: 1 }), 's', 1000), undefined);
    assert.equal(boundError(Object.assign(new Error('x'), { killed: true, code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }), 's', 1000), undefined);
    assert.equal(boundError(undefined, 's', 1000), undefined);
    assert.equal(boundError('text', 's', 1000), undefined);
  });
});

describe('timedOutRequest', () => {
  it('names the request and the bound for the TimeoutError of AbortSignal.timeout', async () => {
    // the reason AbortSignal.timeout gives once it fires: a TimeoutError, which is what fetch rejects with
    const signal = AbortSignal.timeout(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const timeout = signal.reason;
    assert.equal(timeout.name, 'TimeoutError');
    const named = timedOutRequest('GET /api/jobs', timeout, 30_000);
    assert.equal(named.message, 'GET /api/jobs did not answer within 30 s (the machine may be slow)');
    assert.equal(named.cause, timeout);
  });

  it('says nothing for another failure', () => {
    assert.equal(timedOutRequest('GET /x', new Error('connect ECONNREFUSED'), 30_000), undefined);
    assert.equal(timedOutRequest('GET /x', undefined, 30_000), undefined);
  });
});

describe('until', () => {
  const clock = () => {
    const state = { at: 0, pauses: 0 };
    return { state, now: () => state.at, sleep: (ms) => { state.at += ms; state.pauses += 1; return Promise.resolve(); } };
  };

  it('answers the first value that is not undefined, asking again after each poll', async () => {
    const c = clock();
    let calls = 0;
    const got = await until('thing', 10, () => (++calls === 3 ? 'here' : undefined), { sleep: c.sleep, now: c.now, pollMs: 1000 });
    assert.equal(got, 'here');
    assert.equal(c.state.pauses, 2);
  });

  it('fails when the limit is up, naming what was waited for, the bound and the slow machine', async () => {
    const c = clock();
    await assert.rejects(
      until('finished import', 5, () => undefined, { sleep: c.sleep, now: c.now, pollMs: 1000 }),
      { message: 'no finished import within 5 s (the machine may be slow)' },
    );
    assert.ok(c.state.at >= 5000 && c.state.at <= 6000, String(c.state.at));
  });

  it('asks once more at the end of the limit before it fails, and does not fail a wait that answers in time', async () => {
    const c = clock();
    let calls = 0;
    const got = await until('x', 2, () => (++calls === 3 ? 7 : undefined), { sleep: c.sleep, now: c.now, pollMs: 1000 });
    assert.equal(got, 7);
  });
});

describe('SMOKE_BOUNDS (task w3clip)', () => {
  // Measured on a fast PC: the import 2.1 s, 4.1 s with the video transform (ffmpeg's first run), the upload job 1.0 s, the worker's answer and the health under a second.
  it('gives the waits that are CPU work (the import with its transforms, the worker, the web) room for a VM ten times slower and then some', () => {
    assert.ok(SMOKE_BOUNDS.importS >= 300, String(SMOKE_BOUNDS.importS));
    assert.ok(SMOKE_BOUNDS.workerS >= 120, String(SMOKE_BOUNDS.workerS));
    assert.ok(SMOKE_BOUNDS.healthS >= 180, String(SMOKE_BOUNDS.healthS));
  });

  it('keeps the waits and bounds that are not CPU work where they were, all far above what the fast PC needed', () => {
    assert.equal(SMOKE_BOUNDS.uploadS, 120);
    assert.equal(SMOKE_BOUNDS.receivingS, 60);
    assert.equal(SMOKE_BOUNDS.toolMs, 60_000);
    assert.equal(SMOKE_BOUNDS.requestMs, 30_000);
  });
});
