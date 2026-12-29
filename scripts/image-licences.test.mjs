// Tests for scripts/image-licences.mjs: the files a built image must carry for its licences (AIM's own, the notices, the texts of the programs it downloads, the common
// licence texts and the copyright file of each Debian package it installs), and the one `ls` the smoke runs in the image to prove them. The container is a stand-in
// that answers as `ls` does; scripts/smoke.mjs wires the real `docker run`, and the controller's image build proves the real list.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DEBIAN_PACKAGES, IMAGE_LICENCE_FILES, imageLicenceProblem, licenceListCommand, proveImageLicences } from './image-licences.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const IMAGE = 'aim:test';

/** What `ls -1 -d <paths>` prints for the paths that exist, as a container would. */
const listing = (present) => `${present.join('\n')}\n`;

/** A `run` that stands in for the container: it answers as `ls` does, naming what is missing on stderr and exiting 2. */
function containerWith(present) {
  const calls = [];
  const run = (command) => {
    calls.push(command);
    const asked = command.slice(3);
    const missing = asked.filter((file) => !present.includes(file));
    const stdout = listing(asked.filter((file) => present.includes(file)));
    if (missing.length === 0) return stdout;
    const stderr = missing.map((file) => `ls: cannot access '${file}': No such file or directory`).join('\n');
    throw Object.assign(new Error(`Command failed: docker run ${stderr}`), { code: 2, stdout, stderr });
  };
  return { run, calls };
}

describe('the files a built image must carry for its licences', () => {
  it('are these 16, in this order: AIM\'s licence and notices, the three downloaded texts, three common licence texts, and a copyright file for each Debian program', () => {
    assert.deepEqual(IMAGE_LICENCE_FILES, [
      '/app/LICENSE',
      '/app/THIRD-PARTY-NOTICES.md',
      '/usr/share/doc/rclone/COPYING',
      '/usr/share/doc/restic/LICENSE',
      '/usr/share/doc/dnglab/LICENSE',
      '/usr/share/common-licenses/GPL-2',
      '/usr/share/common-licenses/GPL-3',
      '/usr/share/common-licenses/LGPL-2.1',
      '/usr/share/doc/ffmpeg/copyright',
      '/usr/share/doc/hugin-tools/copyright',
      '/usr/share/doc/enfuse/copyright',
      '/usr/share/doc/enblend/copyright',
      '/usr/share/doc/gphoto2/copyright',
      '/usr/share/doc/perl-base/copyright',
      '/usr/share/doc/exfatprogs/copyright',
      '/usr/share/doc/tini/copyright',
    ]);
    assert.equal(new Set(IMAGE_LICENCE_FILES).size, IMAGE_LICENCE_FILES.length, 'no file twice');
  });

  it('name each Debian package that owns a program the image installs (ffmpeg and ffprobe, Hugin\'s tools, enfuse, enblend, gphoto2, perl, the exFAT tools and tini)', () => {
    assert.deepEqual(DEBIAN_PACKAGES, ['ffmpeg', 'hugin-tools', 'enfuse', 'enblend', 'gphoto2', 'perl-base', 'exfatprogs', 'tini']);
    assert.deepEqual(IMAGE_LICENCE_FILES.slice(8), DEBIAN_PACKAGES.map((name) => `/usr/share/doc/${name}/copyright`));
  });

  it('are each a path the Dockerfile puts there (the texts and the two files of /app) or one Debian packages the image installs', () => {
    const dockerfile = readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
    for (const file of IMAGE_LICENCE_FILES.slice(2, 5)) assert.ok(dockerfile.includes(` ${file}\n`), `the Dockerfile copies ${file}`);
    assert.ok(dockerfile.includes('COPY LICENSE THIRD-PARTY-NOTICES.md ./\n'));
    const installed = (dockerfile.split('\n').find((line) => line.includes(' ffmpeg ') && line.includes(' tini')) ?? '').trim().split(' ');
    for (const name of ['ffmpeg', 'hugin-tools', 'enfuse', 'enblend', 'gphoto2', 'exfatprogs', 'tini']) assert.ok(installed.includes(name), `the image installs ${name}`);
  });
});

describe('the command that lists them', () => {
  it('is one `ls` of every file, one per line, naming the files themselves (-d)', () => {
    assert.deepEqual(licenceListCommand(), ['ls', '-1', '-d', ...IMAGE_LICENCE_FILES]);
  });
});

describe('the image check', () => {
  it('passes when `ls` finds every file, in one container', async () => {
    const { run, calls } = containerWith(IMAGE_LICENCE_FILES);
    assert.equal(await proveImageLicences({ run, image: IMAGE }), undefined);
    assert.equal(calls.length, 1, 'one container for the whole list');
    assert.deepEqual(calls[0], licenceListCommand());
  });

  it('fails and names the file when one is missing', async () => {
    const { run } = containerWith(IMAGE_LICENCE_FILES.filter((file) => file !== '/usr/share/doc/dnglab/LICENSE'));
    const problem = await proveImageLicences({ run, image: IMAGE });
    assert.match(problem ?? '', /the image aim:test lacks 1 licence file: \/usr\/share\/doc\/dnglab\/LICENSE/);
  });

  it('names every missing file in one failure, in the list\'s order', async () => {
    const gone = ['/app/THIRD-PARTY-NOTICES.md', '/usr/share/common-licenses/LGPL-2.1', '/usr/share/doc/tini/copyright'];
    const { run } = containerWith(IMAGE_LICENCE_FILES.filter((file) => !gone.includes(file)));
    assert.match((await proveImageLicences({ run, image: IMAGE })) ?? '', /lacks 3 licence files: \/app\/THIRD-PARTY-NOTICES\.md, \/usr\/share\/common-licenses\/LGPL-2\.1, \/usr\/share\/doc\/tini\/copyright$/);
  });

  it('names all 16 when the container lists nothing', async () => {
    const { run } = containerWith([]);
    const problem = (await proveImageLicences({ run, image: IMAGE })) ?? '';
    assert.match(problem, /lacks 16 licence files/);
    for (const file of IMAGE_LICENCE_FILES) assert.ok(problem.includes(file), file);
  });

  it('does not take a file for found because some other line of the output looks like it', async () => {
    const run = () => `${IMAGE_LICENCE_FILES.filter((file) => file !== '/app/LICENSE').join('\n')}\n/app/LICENSE.bak\n`;
    assert.match((await proveImageLicences({ run, image: IMAGE })) ?? '', /lacks 1 licence file: \/app\/LICENSE$/);
  });

  it('says what the container said when it could not run `ls` at all (no file is named: none was judged)', async () => {
    const run = () => Promise.reject(Object.assign(new Error('Command failed'), { stdout: '', stderr: "Unable to find image 'aim:test' locally\nsecond line" }));
    const problem = (await proveImageLicences({ run, image: IMAGE })) ?? '';
    assert.match(problem, /could not list the licence files in the image aim:test: Unable to find image 'aim:test' locally$/);
    assert.ok(!problem.includes('lacks'));
  });

  it('says so when `ls` failed but listed every file (a failure that is not a missing file)', async () => {
    const run = () => Promise.reject(Object.assign(new Error('Command failed'), { code: 1, stdout: listing(IMAGE_LICENCE_FILES), stderr: 'ls: reading directory: Input/output error' }));
    assert.match((await proveImageLicences({ run, image: IMAGE })) ?? '', /could not list the licence files in the image aim:test: ls: reading directory: Input\/output error$/);
  });

  it('keeps the bound\'s own words when the container did not finish', async () => {
    const run = () => Promise.reject(Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM', stdout: '', stderr: '' }));
    assert.match((await proveImageLicences({ run, image: IMAGE })) ?? '', /could not list the licence files in the image aim:test: timed out$/);
  });
});

describe('imageLicenceProblem', () => {
  it('reads the listing alone, whatever the exit said', () => {
    assert.equal(imageLicenceProblem({ image: IMAGE, stdout: listing(IMAGE_LICENCE_FILES) }), undefined);
    assert.match(imageLicenceProblem({ image: IMAGE, stdout: listing(IMAGE_LICENCE_FILES.slice(1)) }) ?? '', /lacks 1 licence file: \/app\/LICENSE$/);
    assert.match(imageLicenceProblem({ image: IMAGE, stdout: '' }) ?? '', /lacks 16 licence files/);
  });

  it('copes with CRLF line ends and an output that is not text', () => {
    assert.equal(imageLicenceProblem({ image: IMAGE, stdout: IMAGE_LICENCE_FILES.join('\r\n') }), undefined);
    assert.match(imageLicenceProblem({ image: IMAGE, stdout: undefined }) ?? '', /lacks 16 licence files/);
  });
});

describe('scripts/smoke.mjs', () => {
  const smoke = readFileSync(path.join(ROOT, 'scripts', 'smoke.mjs'), 'utf8');

  it('runs the check in a container of the image with `ls` as the entrypoint, as its tool checks do, before it starts the stack\'s steps, and not for a native run', () => {
    assert.ok(smoke.includes("from './image-licences.mjs'"));
    assert.ok(smoke.includes("['run', '--rm', '--pull', 'never', '--entrypoint', cmd, IMAGE, ...args]"), 'the container runs the command as its entrypoint, as the HEIC check does');
    assert.ok(smoke.includes('proveImageLicences({ run, image: IMAGE })'));
    assert.match(smoke, /if \(!OPTIONS\.native\) await checkImageLicences\(\);/);
    assert.ok(smoke.indexOf('await checkImageLicences();') < smoke.indexOf('await waitForHealth();'));
  });
});
