// Tests for scripts/smoke-options.mjs: with none of the new variables set the smoke reads the literals it always read (so
// `preflight:image` runs it as before), and a native run's values come through. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { helperProblem, shownPath, smokeOptions, toolFound } from './smoke-options.mjs';

const ROOT = path.join(path.sep, 'repo');

describe('smokeOptions', () => {
  it('defaults to the literals the smoke used before the options existed', () => {
    assert.deepEqual(smokeOptions({}, ROOT), {
      baseUrl: 'http://127.0.0.1:8000',
      image: 'aim',
      exportRoot: '/import',
      importDir: path.join(ROOT, 'e2e', 'import'),
      native: false,
    });
  });

  it('treats an empty variable as unset', () => {
    const empty = { SMOKE_URL: '', SMOKE_IMAGE: '', SMOKE_EXPORT_ROOT: '', SMOKE_IMPORT_DIR: '', SMOKE_NATIVE: '' };
    assert.deepEqual(smokeOptions(empty, ROOT), smokeOptions({}, ROOT));
  });

  it('keeps the image run as it was: only SMOKE_URL and SMOKE_IMAGE, as preflight:image and the Jenkinsfile pass them', () => {
    const options = smokeOptions({ SMOKE_URL: 'http://127.0.0.1:49152', SMOKE_IMAGE: 'aim:ci' }, ROOT);
    assert.equal(options.baseUrl, 'http://127.0.0.1:49152');
    assert.equal(options.image, 'aim:ci');
    assert.equal(options.exportRoot, '/import');
    assert.equal(options.importDir, path.join(ROOT, 'e2e', 'import'));
    assert.equal(options.native, false);
  });

  it('takes a native run from the three new variables', () => {
    const options = smokeOptions({ SMOKE_EXPORT_ROOT: 'D:\\tmp\\import', SMOKE_IMPORT_DIR: 'D:\\tmp\\import', SMOKE_NATIVE: '1' }, ROOT);
    assert.equal(options.exportRoot, 'D:\\tmp\\import');
    assert.equal(options.importDir, 'D:\\tmp\\import');
    assert.equal(options.native, true);
  });

  it('is native only for exactly 1', () => {
    assert.equal(smokeOptions({ SMOKE_NATIVE: '0' }, ROOT).native, false);
    assert.equal(smokeOptions({ SMOKE_NATIVE: 'true' }, ROOT).native, false);
  });
});

describe('shownPath', () => {
  it('names the default import folder as the smoke always printed it', () => {
    const dated = path.join(ROOT, 'e2e', 'import', '2026', '2026-10-23');
    assert.equal(shownPath(ROOT, dated), 'e2e/import/2026/2026-10-23');
  });

  it('names a folder outside the repo as it is', () => {
    const outside = path.join(path.sep, 'tmp', 'aim-native', 'import');
    assert.equal(shownPath(ROOT, outside), outside);
  });
});

describe('toolFound', () => {
  const tools = [
    { name: 'ffmpeg', found: false },
    { name: 'rclone', found: true },
  ];

  it('is true for a tool listed as found', () => {
    assert.equal(toolFound(tools, 'rclone'), true);
  });

  it('is false for a tool listed as missing, for an unknown one and for no list', () => {
    assert.equal(toolFound(tools, 'ffmpeg'), false);
    assert.equal(toolFound(tools, 'restic'), false);
    assert.equal(toolFound(undefined, 'ffmpeg'), false);
  });
});

describe('helperProblem', () => {
  const missing = '{"items":[{"message":"The Windows helper is missing: tools may be left running after a crash"}]}';

  it('names the problem on Windows', () => {
    assert.match(helperProblem('win32', missing) ?? '', /Windows helper/);
  });

  it('finds nothing on Windows when the worker said nothing', () => {
    assert.equal(helperProblem('win32', '{"items":[]}'), undefined);
  });

  it('checks nothing off Windows, where there is no helper', () => {
    assert.equal(helperProblem('linux', missing), undefined);
    assert.equal(helperProblem('darwin', missing), undefined);
  });
});
