// The Windows container image is gone (design §6.11): no tracked file outside the docs, the CHANGELOG, the plan and the original spec names its Dockerfile, its tags or the
// variable only that image set. The history lives in those places (they say what was); a script, a pipeline file, a README line or a test that still named them would be
// code or text for an image that cannot be built. `corepack pnpm test:scripts` runs it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { listFiles } from './list-files.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const SELF = 'scripts/windows-image-gone.test.mjs';

/** What the image was called: its Dockerfile, the variable it set, a `-win` registry tag (`:<version>-win`, `1.18.1-win`, `latest-win`) and its local name `aim-ci-win`. Node's own Windows zip and the folder in it, `node-v24.22.3-win-x64.zip` and `node-v24.22.3-win-x64/`, and the desktop app's own files, `AIM-1.19.0-win-x64-setup.exe` and `AIM-1.19.0-win-x64.zip` (design 6.10), are no tag of it; a `1.19.0-win-x64` tag would be. */
const NAMES = /Dockerfile\.windows|AIM_IN_CONTAINER|(?<=[\d>])-win\b(?!-x64(?:\.zip|-setup\.exe|\/))|latest-win\b|aim-ci-win\b/;

/** Where the past may still be told: docs/ (the plan, the register, the specs, the guides), the CHANGELOG, and the original spec at the root (a record of what was designed). */
const HISTORY = (file) => file.startsWith('docs/') || file === 'CHANGELOG.md' || file.startsWith('AIM — Automatic Import Machine Spec');

describe('the Windows container image is not named any more', () => {
  it('the matcher sees every name of it, and none of the native Windows run\'s (so a pass means something)', () => {
    for (const named of ['COPY Dockerfile.windows dist', 'AIM_IN_CONTAINER=1', ':<version>-win', '1.19.0-win-x64', 'aim:1.18.1-win', 'aim:latest-win', 'aim-ci-win:abcdef12', '1.19.0-win', 'aim:1.19.0-win-x64', 'aim:1.19.0-win-x64-setup']) {
      assert.match(named, NAMES, named);
    }
    for (const kept of ['fake-win-helper.mjs', 'scripts/build-win-helper.mjs', 'dnglab-win-x64_v0.8.0.zip', 'node-v24.22.3-win-x64.zip', 'node-v24.22.3-win-x64/node.exe', 'AIM-1.19.0-win-x64-setup.exe', 'AIM-<version>-win-x64-setup.exe', 'AIM-1.19.0-win-x64.zip', 'AIM-<version>-win-x64.zip', 'volume-lister-win.ts', 'aim-win-helper-', ':<version>-arm64', 'win32-x64']) {
      assert.doesNotMatch(kept, NAMES, kept);
    }
  });

  it('no tracked file outside docs/, the CHANGELOG and the original spec names Dockerfile.windows, a -win image tag or AIM_IN_CONTAINER', () => {
    const named = listFiles(ROOT)
      .filter((file) => file !== SELF && !HISTORY(file))
      .filter((file) => NAMES.test(readFileSync(path.join(ROOT, file), 'utf8')));
    assert.deepEqual(named, []);
  });
});
