// Tests for the loop-suite runner (scripts/preflight-loop.mjs), run as its own process. Run with
// `node --test scripts/preflight-loop.test.mjs` (`corepack pnpm test:scripts` runs every
// scripts/*.test.mjs). Only the refusals that come before any container are tested here; the suite
// itself needs a privileged container (`corepack pnpm preflight:loop`).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { after, before, describe, it } from 'node:test';

const LOOP = join(import.meta.dirname, 'preflight-loop.mjs');

/** An empty directory for PATH: a run that got past the refusal would fail to start docker, never build or run a container. */
let noTools;
before(async () => {
  noTools = await mkdtemp(join(tmpdir(), 'aim-loop-test-'));
});
after(async () => {
  await rm(noTools, { recursive: true, force: true });
});

/** Runs preflight-loop.mjs with `env` over this process's environment; resolves with its exit code and stderr. */
function runLoop(env) {
  // PATH under every spelling Windows may give it, so the one set below is the only one.
  const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
  const child = spawn(process.execPath, [LOOP], { env: { ...base, PATH: noTools, ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stderr }));
  });
}

describe('preflight:loop on CI (R191)', () => {
  it('refuses AIM_LOOP_SKIP with exit 2 before any docker call', { timeout: 30_000 }, async () => {
    const result = await runLoop({ CI: '1', AIM_LOOP_SKIP: 'exfat' });
    assert.equal(result.code, 2, result.stderr);
    assert.match(result.stderr, /AIM_LOOP_SKIP=exfat is refused on CI/);
    assert.doesNotMatch(result.stderr, /docker/);
  });
});
