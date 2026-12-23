// What the app smoke does differently on Linux (scripts/app-linux.mjs): the fakes and their markers, the app's places, the shell among the processes. Plain logic, run on made-up
// files and trees; one case runs a real fake with sh and runs on Linux only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { describe, it } from 'node:test';
import { FAKE_PROGRAMS, LINUX_DROPPED, appDirOfExe, appPlaces, fakeScript, fakesProblems, lockSocketProblem, readMarkers, shellOf, writeFakes } from './app-linux.mjs';

describe('the fake programs', () => {
  it('are exactly the four the product ships its own copy of', () => {
    assert.deepEqual(FAKE_PROGRAMS, ['gphoto2', 'ffmpeg', 'perl', 'exiftool']);
  });

  it('are scripts that write their name and arguments to their marker and end with 1', () => {
    assert.equal(fakeScript('perl', '/m'), `#!/bin/sh\necho "perl $*" >> '/m/perl'\nexit 1\n`);
    assert.match(fakeScript('perl', "/m/it's"), /echo "perl \$\*" >> '\/m\/it'\\''s\/perl'/);
  });

  it('are written executable into the fakes folder, with the markers folder made beside it', () => {
    const made = [];
    writeFakes({ folder: '/f', markers: '/m', io: { mkdir: (dir) => made.push(['mkdir', dir]), write: (file, text) => made.push(['write', file, text]), chmod: (file, mode) => made.push(['chmod', file, mode]) } });
    assert.deepEqual(made.slice(0, 2), [['mkdir', '/f'], ['mkdir', '/m']]);
    assert.deepEqual(made.filter(([what]) => what === 'chmod'), FAKE_PROGRAMS.map((name) => ['chmod', `/f/${name}`, 0o755]));
    assert.deepEqual(made.filter(([what]) => what === 'write').map(([, file, text]) => [file, text]), FAKE_PROGRAMS.map((name) => [`/f/${name}`, fakeScript(name, '/m')]));
  });

  it('leave markers that are read in the order of the list, each with every start it wrote', () => {
    const files = new Map([['/m/perl', 'perl -e 1\nperl -v\n'], ['/m/gphoto2', 'gphoto2 --auto-detect\n'], ['/m/exiftool', '']]);
    const found = readMarkers({ markers: '/m', io: { exists: (file) => files.has(file), read: (file) => files.get(file) } });
    assert.deepEqual(found, [{ program: 'gphoto2', lines: ['gphoto2 --auto-detect'] }, { program: 'perl', lines: ['perl -e 1', 'perl -v'] }, { program: 'exiftool', lines: ['exiftool'] }]);
    assert.deepEqual(readMarkers({ markers: '/m', io: { exists: () => false, read: () => '' } }), []);
  });

  it('are on the PATH first and executable, or the problems say which is not', () => {
    const io = (missing = []) => ({ executable: (file) => !missing.includes(file) });
    assert.deepEqual(fakesProblems({ pathValue: '/f:/usr/bin', folder: '/f', io: io() }), []);
    assert.match(fakesProblems({ pathValue: '/usr/bin:/f', folder: '/f', io: io() }).join('\n'), /expected it to start with the fakes folder \/f, observed "\/usr\/bin"/);
    assert.match(fakesProblems({ pathValue: '/f', folder: '/f', io: io(['/f/perl']) }).join('\n'), /expected the fake perl in \/f, executable, observed none/);
  });

  it('really write the marker and end with 1 when sh runs them (Linux only)', { skip: process.platform !== 'linux' && 'Linux only: it runs sh' }, () => {
    const root = mkdtempSync(path.join(tmpdir(), 'aim-fakes-'));
    try {
      writeFakes({ folder: path.join(root, 'fakes'), markers: path.join(root, 'markers') });
      for (const name of FAKE_PROGRAMS) assert.ok((statSync(path.join(root, 'fakes', name)).mode & 0o111) !== 0, `${name} is executable`);
      let code;
      try {
        execFileSync(path.join(root, 'fakes', 'exiftool'), ['-ver', 'a b']);
      } catch (error) {
        code = error.status;
      }
      assert.equal(code, 1);
      assert.deepEqual(readdirSync(path.join(root, 'markers')), ['exiftool']);
      assert.equal(readFileSync(path.join(root, 'markers', 'exiftool'), 'utf8'), 'exiftool -ver a b\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the variables the app never inherits on Linux', () => {
  it('are Chromium\'s own settings, the buses and every XDG variable, whatever the case', () => {
    for (const name of ['CHROME_DEVEL_SANDBOX', 'chrome_wrapper', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'XDG_DATA_HOME']) assert.ok(LINUX_DROPPED.test(name), name);
    for (const name of ['DISPLAY', 'PATH', 'HOME', 'LANG', 'WAYLAND_DISPLAY', 'XAUTHORITY']) assert.ok(!LINUX_DROPPED.test(name), name);
  });
});

describe('lockSocketProblem', () => {
  it('has nothing to say of a temp folder whose lock socket fits 108 bytes, and names one that does not', () => {
    assert.equal(lockSocketProblem('/tmp/José Müller/tmp'), undefined);
    const longest = `/${'x'.repeat(108 - 1 - 'aim-lock-'.length - 36 - '.sock'.length - 1)}`;
    assert.equal(lockSocketProblem(longest), undefined);
    assert.match(lockSocketProblem(`${longest}x`), /expected the worker's lock socket in it to fit 108 bytes, observed 109/);
  });

  it('counts the bytes of the name, not its letters', () => {
    const padded = `/${'é'.repeat(25)}`;
    assert.match(lockSocketProblem(`${padded}${'é'.repeat(6)}`) ?? '', /observed \d+/);
  });
});

describe('appPlaces and appDirOfExe', () => {
  it('give the app\'s Node and tools by its layout, for each architecture', () => {
    assert.deepEqual(appPlaces('/t/app', 'x64'), { appDir: '/t/app', node: '/t/app/resources/aim/node/bin/node', toolsDir: '/t/app/resources/aim/tools/linux-x64' });
    assert.equal(appPlaces('/t/app', 'arm64').toolsDir, '/t/app/resources/aim/tools/linux-arm64');
  });

  it('read the folder from the shell\'s own exe link, with or without the mark of a replaced file, and only for the program aim', () => {
    assert.equal(appDirOfExe('/t/appimage_extracted_ab12/aim'), '/t/appimage_extracted_ab12');
    assert.equal(appDirOfExe('/t/José Müller/x/aim (deleted)'), '/t/José Müller/x');
    assert.equal(appDirOfExe('/t/x/AIM-1.0.0.AppImage'), undefined);
    assert.equal(appDirOfExe('aim'), undefined);
    assert.equal(appDirOfExe(undefined), undefined);
  });
});

describe('shellOf', () => {
  const tree = [
    { pid: 10, ppid: 1, exe: '/s/AIM-1.0.0-linux-x86_64.AppImage' },
    { pid: 20, ppid: 10, exe: '/t/x/aim' },
    { pid: 21, ppid: 20, exe: '/t/x/aim' },
    { pid: 22, ppid: 20, exe: '/t/x/resources/aim/node/bin/node' },
  ];

  it('is the child of the runtime that runs aim, and never the runtime or a child of the shell', () => {
    assert.equal(shellOf(10, tree)?.pid, 20);
  });

  it('is nothing while the runtime has no such child (it is still extracting)', () => {
    assert.equal(shellOf(10, [tree[0]]), undefined);
    assert.equal(shellOf(10, [tree[0], { pid: 20, ppid: 10, exe: undefined }]), undefined);
  });
});
