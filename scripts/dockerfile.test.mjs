// Pins what the Linux Dockerfile must keep now that the arm64 image is the only platform image built from it besides the controller's
// amd64 one: no memory option for the web build (by design, there is no cap), and that no Windows image's file is left in its build
// context. The Dockerfile is text, so this reads it.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT = path.join(import.meta.dirname, '..');
const read = (name) => readFileSync(path.join(ROOT, name), 'utf8');

describe('the Linux Dockerfile', () => {
  it('is not changed by the platform images: no memory option for the web build, nothing for arm64 (by design, there is no memory cap)', () => {
    const linux = read('Dockerfile');
    assert.ok(!/NODE_BUILD_OPTIONS|NODE_OPTIONS|max-old-space/.test(linux));
    assert.ok(linux.includes('\nRUN pnpm --filter @aim/web build\n'));
  });

  it('is the only Dockerfile of the repository: the Windows image has no file and no .dockerignore line', () => {
    assert.ok(existsSync(path.join(ROOT, 'Dockerfile')));
    assert.ok(!existsSync(path.join(ROOT, `Dockerfile.${'windows'}`)));
    const listed = read('.dockerignore').split('\n').filter((line) => line.trim() !== '' && !line.startsWith('#'));
    assert.ok(!listed.some((line) => /windows/i.test(line)), 'the ignore file lists nothing of the Windows image');
  });
});
