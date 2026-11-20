// Tests for scripts/smoke-options.mjs: with none of the new variables set the smoke reads the literals it always read (so
// `preflight:image` runs it as before), and a native run's values come through. Run with `corepack pnpm test:scripts`.
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { helperProblem, missingToolsMessage, NATIVE_TOOLS, shownPath, smokeOptions, toolFound } from './smoke-options.mjs';

const ROOT = path.join(path.sep, 'repo');

describe('smokeOptions', () => {
  it('defaults to the literals the smoke used before the options existed', () => {
    assert.deepEqual(smokeOptions({}, ROOT), {
      baseUrl: 'http://127.0.0.1:8000',
      image: 'aim',
      exportRoot: '/import',
      importDir: path.join(ROOT, 'e2e', 'import'),
      native: false,
      rcloneDir: undefined,
      configDir: undefined,
      fakeDir: undefined,
      username: undefined,
      password: undefined,
    });
  });

  it('treats an empty variable as unset', () => {
    const empty = { SMOKE_URL: '', SMOKE_IMAGE: '', SMOKE_EXPORT_ROOT: '', SMOKE_IMPORT_DIR: '', SMOKE_NATIVE: '', SMOKE_RCLONE_DIR: '', SMOKE_CONFIG_DIR: '', SMOKE_FAKE_DIR: '', SMOKE_USERNAME: '', SMOKE_PASSWORD: '' };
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

  it('takes the three folders of a native run: the rclone exporter, the AIM config folder and the fake devices', () => {
    const options = smokeOptions({ SMOKE_NATIVE: '1', SMOKE_RCLONE_DIR: String.raw`D:\tmp\rclone-out`, SMOKE_CONFIG_DIR: String.raw`D:\tmp\config`, SMOKE_FAKE_DIR: String.raw`D:\tmp\fake` }, ROOT);
    assert.equal(options.rcloneDir, String.raw`D:\tmp\rclone-out`);
    assert.equal(options.configDir, String.raw`D:\tmp\config`);
    assert.equal(options.fakeDir, String.raw`D:\tmp\fake`);
  });

  it('takes the user the AIM under test already has (the desktop app run): both names', () => {
    const options = smokeOptions({ SMOKE_USERNAME: 'smoke', SMOKE_PASSWORD: 'pw' }, ROOT);
    assert.equal(options.username, 'smoke');
    assert.equal(options.password, 'pw');
  });

  it('fails loudly when only one of the two is set, an empty one counting as not set', () => {
    assert.throws(() => smokeOptions({ SMOKE_USERNAME: 'smoke' }, ROOT), /set together or not at all: only one of them is set/);
    assert.throws(() => smokeOptions({ SMOKE_PASSWORD: 'pw' }, ROOT), /set together or not at all/);
    assert.throws(() => smokeOptions({ SMOKE_USERNAME: 'smoke', SMOKE_PASSWORD: '' }, ROOT), /set together or not at all/);
    assert.deepEqual([smokeOptions({ SMOKE_USERNAME: '', SMOKE_PASSWORD: '' }, ROOT).username, smokeOptions({}, ROOT).password], [undefined, undefined]);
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

describe('missingToolsMessage', () => {
  it('needs ffmpeg, ffprobe and rclone', () => {
    assert.deepEqual(NATIVE_TOOLS, ['ffmpeg', 'ffprobe', 'rclone']);
  });

  it('names what is missing and the three programs, in one plain line, on every platform', () => {
    for (const platform of ['win32', 'linux', 'darwin']) {
      const text = missingToolsMessage(platform, ['ffmpeg', 'rclone']);
      assert.match(text, /cannot find: ffmpeg, rclone\./, platform);
      assert.match(text, /needs ffmpeg, ffprobe, rclone and/, platform);
      assert.doesNotMatch(text, /\n/, `${platform}: one line`);
      assert.doesNotMatch(text, /skip/i, platform);
    }
  });

  it('points Windows at docs/deploy.md "Tools on Windows" and the ways AIM finds a program there', () => {
    const text = missingToolsMessage('win32', ['ffmpeg']);
    assert.match(text, /docs\/deploy\.md, "Tools on Windows"/);
    assert.match(text, /corepack pnpm tools:fetch/);
    assert.match(text, /AIM_BUNDLED_TOOLS_DIR/);
    assert.doesNotMatch(text, /apt install/);
  });

  it('points Linux at the package, and any other platform at PATH', () => {
    assert.match(missingToolsMessage('linux', ['ffmpeg']), /apt install ffmpeg rclone/);
    assert.doesNotMatch(missingToolsMessage('linux', ['ffmpeg']), /Tools on Windows/);
    assert.match(missingToolsMessage('darwin', ['ffmpeg']), /put them on PATH/);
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
