// The stop waits for the file in flight with no time limit of AIM's own (D154), so Docker's grace period is the only bound a container has: every compose file a person
// runs, and the samples in the README and the spec, say 10 minutes. The two e2e stacks keep what their tests need (the e2e stack restarts and downs its container between
// specs, the loop helper has a trap to finish). Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const ROOT = join(import.meta.dirname, '..');
const graceOf = (file) => [...readFileSync(join(ROOT, file), 'utf8').matchAll(/^\s*stop_grace_period:\s*(\S+)/gm)].map((match) => match[1]);

describe('the stop grace period of the compose files and samples', () => {
  for (const file of ['docker-compose.yml', 'docker-compose.demo.yml', 'README.md', 'AIM — Automatic Import Machine Spec.md']) {
    it(`${file} says 10m, every time it says one`, () => {
      const found = graceOf(file);
      assert.ok(found.length >= 1, `${file} has a stop_grace_period`);
      assert.deepEqual(found, found.map(() => '10m'));
    });
  }

  it('the e2e stacks are left as their tests need them', () => {
    assert.deepEqual(graceOf('docker-compose.e2e.yml'), ['40s']);
    assert.deepEqual(graceOf('docker-compose.e2e.loop.yml'), ['30s']);
  });
});
