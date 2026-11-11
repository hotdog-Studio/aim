// Tests for the real-tool lane's suite list (Task 171, D25): every worker test that runs against a real binary is in it, so a new one
// cannot be left out of the gate by forgetting it (scripts/lane-suites.mjs).
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { LANE_ALLOWED_SKIPS, LANE_SUITES, NOT_LANE_SUITES } from './lane-suites.mjs';

const ROOT = join(import.meta.dirname, '..');

/** Every `*.test.ts` under apps/worker, as paths from the repo root with `/`. */
async function workerTests() {
  const entries = await readdir(join(ROOT, 'apps', 'worker'), { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && e.name.endsWith('.test.ts') && !e.parentPath.includes('node_modules'))
    .map((e) => join(e.parentPath, e.name).slice(ROOT.length + 1).split('\\').join('/'));
}

describe('the real-tool lane suites', () => {
  it('names files that exist, each once', () => {
    for (const suite of LANE_SUITES) assert.ok(existsSync(join(ROOT, suite)), `${suite} does not exist`);
    assert.equal(new Set(LANE_SUITES).size, LANE_SUITES.length);
    for (const suite of Object.keys(NOT_LANE_SUITES)) assert.ok(existsSync(join(ROOT, suite)), `${suite} does not exist`);
  });

  it('holds every worker test that looks for a real binary with commandExists(), bar the ones that say why not', async () => {
    const missing = [];
    for (const file of await workerTests()) {
      if (LANE_SUITES.includes(file) || file in NOT_LANE_SUITES) continue;
      if (readFileSync(join(ROOT, file), 'utf8').includes('commandExists(')) missing.push(file);
    }
    assert.deepEqual(missing, [], 'add these to LANE_SUITES in scripts/lane-suites.mjs (or to NOT_LANE_SUITES with the reason)');
  });

  it('lets only the owner-fixture cases skip, as patterns that match their titles', () => {
    assert.ok(LANE_ALLOWED_SKIPS.every((re) => re instanceof RegExp));
    assert.ok(LANE_ALLOWED_SKIPS.some((re) => re.test("apps/worker/src/transforms/preview-jpeg.lane.test.ts the owner's RAW files > x")));
    assert.ok(!LANE_ALLOWED_SKIPS.some((re) => re.test('apps/worker/src/exporters/restic.lane.test.ts is the release the Dockerfile pins')));
  });
});
