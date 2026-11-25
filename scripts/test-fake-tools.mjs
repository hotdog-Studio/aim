// The stand-ins for the two programs the fetch command starts (Windows' own installer and the system Python), shared by
// scripts/tools-fetch.test.mjs and its killed-run child scripts/test-fetch-child.mjs (Task W3-fetch). They write what the real ones write, as far as
// it is known, and nothing else: no real program is started anywhere in these tests.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const MSI_STATUSES = { admin: 1925, policy: 1625, other: 1603, empty: 0 };

/**
 * The fake msiexec: writes `PFiles/Gamma/bin/gamma(.exe)` (and `nona`) into TARGETDIR, or fails as `scenario` says. `image` (Task w3vcrt) shapes what it
 * lays down: `gamma` and `nona` are the bytes of those two programs (default: a few letters, not a PE), and `extra` lists more files as `{ at, data }`, `at`
 * being a path under TARGETDIR with forward slashes (a merge module's files land in a system-folder directory of the image, beside the product folder).
 */
export function fakeMsiexec(scenario, args, exe, image = {}) {
  const target = args.find((a) => a.startsWith('TARGETDIR=')).slice('TARGETDIR='.length);
  writeFileSync(args[args.indexOf('/L*V') + 1], 'msi log\n');
  if (scenario === 'timeout') return { error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }), status: null, ended: true };
  if (scenario === 'cannot-start') return { error: Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' }), status: null };
  if (scenario in MSI_STATUSES) return { status: MSI_STATUSES[scenario] };
  mkdirSync(path.join(target, 'PFiles', 'Gamma', 'bin'), { recursive: true });
  mkdirSync(path.join(target, 'PFiles', 'Gamma', 'share'), { recursive: true });
  writeFileSync(path.join(target, 'PFiles', 'Gamma', 'bin', `gamma${exe}`), image.gamma ?? 'GAMMA');
  if (scenario !== 'no-nona') writeFileSync(path.join(target, 'PFiles', 'Gamma', 'bin', `nona${exe}`), image.nona ?? 'NONA');
  for (const { at, data } of image.extra ?? []) {
    const file = path.join(target, ...at.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, data);
  }
  writeFileSync(path.join(target, 'PFiles', 'Gamma', 'share', 'data.txt'), 'data');
  writeFileSync(path.join(target, 'gamma-1.0.msi'), 'a copy of the installer, as an administrative image keeps');
  return { status: scenario === 'reboot' ? 3010 : 0 };
}

/**
 * The fake Python: the version check, `-m venv --clear <dir>` (which, like the real one, EMPTIES the folder first and makes the environment's
 * python), and `-m pip install` (which makes the launchers). `hook(stage)` is called after the venv and after pip, where a test may end the process.
 */
export function fakePython({ pip = 'ok', python = 'ok', hook = () => undefined } = {}, file, args, platform) {
  const exe = platform === 'win32' ? '.exe' : '';
  if (args.includes('-c')) return { status: python === 'old' ? 1 : 0 };
  if (args.includes('venv')) {
    const target = args.at(-1);
    if (args.includes('--clear')) rmSync(target, { recursive: true, force: true });
    const scripts = path.join(target, platform === 'win32' ? 'Scripts' : 'bin');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(path.join(scripts, `python${exe}`), 'python');
    hook('venv-made');
    return { status: 0 };
  }
  if (!args.includes('pip')) return { status: 1 };
  if (pip === 'fails') return { status: 1, stderr: 'line one\nERROR: hash mismatch\nTHESE PACKAGES DO NOT MATCH THE HASHES' };
  writeFileSync(path.join(path.dirname(file), `delta${exe}`), 'launcher');
  writeFileSync(path.join(path.dirname(file), `delta-debug${exe}`), 'launcher');
  hook('pip-done');
  return { status: 0 };
}
