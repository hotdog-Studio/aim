// Tests for the AppImage's "runs anywhere" proof (scripts/appimage-anywhere.mjs and the program it runs inside each image, scripts/appimage-anywhere-check.mjs): the image lists, the
// arguments of the extraction and of one image run, the verdict for every failure it names, the order of the docker calls and the clean-up in every outcome, the build of the check
// program from the worker's own bundler options, and (on Linux only) the built check program run over a made-up server folder. Nothing here starts Docker: every docker call goes
// through a runner of the test's own that records what was asked.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { URL } from 'node:url';
import { pinsOf } from './assert-lane-tools.mjs';
import { UBUNTU_IMAGE } from './appimage-image.mjs';
import {
  ANYWHERE_IMAGES,
  APP_DIR,
  APPIMAGE_ENTRY,
  CHUNK_SIZE,
  buildCheckProgram,
  CHECK_FILE,
  checkBuildOptions,
  EXIF_DATE,
  EXTRA_PROBES,
  extractionArgs,
  imageLine,
  imageRunArgs,
  imageWords,
  judgeImage,
  loadWorkerBuild,
  loadWorkerConfig,
  LOADER_ERROR,
  makeCheckFolder,
  MAX_BUFFER,
  bufferedSpawnSync,
  expectedShipped,
  hostStart,
  optionProblem,
  parseArgs,
  probesForAnywhere,
  proveAnywhere,
  pullArgs,
  removalCommands,
  specOf,
  encodeSpec,
  streamExtraction,
  tarEntries,
  writeTar,
} from './appimage-anywhere.mjs';
import { probesForBundle } from './lane-tools.mjs';
import { loadManifest, nodeOf, toolsOf } from './tools-manifest.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const PINS = pinsOf(readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8'), readFileSync(path.join(ROOT, 'scripts', 'ascmhl-requirements.txt'), 'utf8'));
const MANIFEST = loadManifest();
const NODE_VERSION = nodeOf(MANIFEST, 'linux-x64').version;
const PROBES = probesForAnywhere(PINS);
const NOT_LINUX = process.platform !== 'linux' && 'Linux only: a built program that reads /proc, runs shell scripts by their execute bit and starts the machine\'s own Perl';

const APPIMAGE = path.resolve('aim-out', 'AIM-1.20.0-linux-x86_64.AppImage');
const CHECK_DIR = path.resolve('aim-check');
const ID = 'abc123';
const VOLUME = `aim-anywhere-x64-${ID}`;
const EXTRACT = `${VOLUME}-extract`;
const DIGEST = /@sha256:[0-9a-f]{64}$/;

/** The programs the Linux keys ship, as the build writes them in shipped-programs.txt: the provides and the alsoChecks of every tool the manifest ships. */
const shippedOf = (key) => [...new Set(Object.values(toolsOf(MANIFEST, key)).filter((tool) => tool.ships === true).flatMap((tool) => [...tool.provides, ...(tool.alsoChecks ?? [])]))].toSorted();
const SHIPPED = shippedOf('linux-x64');

/** What a healthy program answers to its probe, by command (the lane's own wording, which the probes' `expect` look for). */
const HEALTHY = {
  rclone: `rclone v${PINS.rclone}\n- os/version: ubuntu`,
  restic: `restic ${PINS.restic} compiled with go`,
  dnglab: `dnglab ${PINS.dnglab}`,
  ffmpeg: 'ffmpeg version 4.4.2',
  ffprobe: 'ffprobe version 4.4.2',
  align_image_stack: 'align_image_stack: align overlapping images',
  enfuse: 'enfuse 4.2',
  enblend: 'enblend 4.2',
  pto_gen: 'pto_gen: generate project file from images',
  cpfind: "Hugin's cpfind 2021.0.0",
  cpclean: 'cpclean: remove wrong control points',
  autooptimiser: 'autooptimiser: optimize image positions',
  pano_modify: 'pano_modify: change output parameters',
  hugin_executor: 'usage',
  nona: 'nona: stitch a panorama image',
  gphoto2: 'ptpip:\nusb:\nNumber of supported cameras: 2\n"USB PTP Class Camera"',
  perl: 'perl v5.34.0',
};
const HEALTHY_PERL = '/aim/squashfs-root/resources/aim/tools/linux-x64/perl/usr/bin/perl';

/** The document the check program prints for a healthy image. */
function healthyReport({ shipped = SHIPPED, node = `v${NODE_VERSION}` } = {}) {
  return {
    node,
    arch: 'x64',
    folder: '/aim/squashfs-root/resources/aim/tools/linux-x64',
    shipped,
    modules: [
      { name: 'better-sqlite3', status: 'ok', answer: 1 },
      { name: 'sharp', status: 'ok' },
      { name: '@node-rs/argon2', status: 'ok' },
    ],
    programs: PROBES.filter((probe) => shipped.includes(probe.cmd)).map((probe) => ({
      name: probe.name,
      cmd: probe.cmd,
      state: 'answered',
      via: 'bundled',
      path: `/aim/squashfs-root/resources/aim/tools/linux-x64/${probe.cmd}`,
      status: 0,
      signal: null,
      out: HEALTHY[probe.cmd] ?? 'usage',
    })),
    exiftool: { state: 'read', perl: HEALTHY_PERL, perlReal: HEALTHY_PERL, written: EXIF_DATE, readBack: EXIF_DATE, processes: [{ pid: 7, exe: HEALTHY_PERL }] },
  };
}

/** What `docker run` of an image gives back for `report`. */
const printed = (report, extra = {}) => ({ status: 0, stdout: `${JSON.stringify(report)}\n`, stderr: '', ...extra });
const CTX = { probes: PROBES, expectedNode: NODE_VERSION, expectedShipped: SHIPPED };
const problemsOf = (result) => judgeImage(result, CTX).problems;

/** The report of a healthy image with `change` applied to a copy: the one case under test breaks one thing. */
function broken(change) {
  const report = JSON.parse(JSON.stringify(healthyReport()));
  change(report);
  return report;
}
const programOf = (report, name) => report.programs.find((program) => program.name === name);

describe('the image lists', () => {
  it('names the six x64 images and the three arm64 images, each by tag and digest', () => {
    assert.deepEqual(
      ANYWHERE_IMAGES.x64.map((image) => image.split('@')[0]),
      ['ubuntu:22.04', 'ubuntu:24.04', 'debian:12', 'debian:13', 'fedora:latest', 'archlinux:latest'],
    );
    assert.deepEqual(
      ANYWHERE_IMAGES.arm64.map((image) => image.split('@')[0]),
      ['ubuntu:22.04', 'debian:12', 'fedora:latest'],
    );
    for (const image of [...ANYWHERE_IMAGES.x64, ...ANYWHERE_IMAGES.arm64]) assert.match(image, DIGEST, image);
  });

  it('pins the images by the digests the multi-arch indexes have, and shares the Ubuntu 22.04 one with the build image', () => {
    assert.deepEqual(ANYWHERE_IMAGES.x64, [
      'ubuntu:22.04@sha256:f8094bc50f643efc04935a4bc01e4050c7e117cfaefc6653c8215aa876f7762f',
      'ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09',
      'debian:12@sha256:b67460dbc208490b4a9bc304fbf64bdbba683ac535343686e2fe5639eeffd9e6',
      'debian:13@sha256:db311a288aef4e4e0a3c2c1de9a948150774c7a16ac449fc117c899faff8902c',
      'fedora:latest@sha256:a7d72ba2745b100a3351087472e5ee7b2450af7cf331e7673007e3817612839c',
      'archlinux:latest@sha256:ff915a70e9b20e35d4bd0b596df4d5955ad252c3df03b9fcc8f71890ea5ae334',
    ]);
    assert.deepEqual(ANYWHERE_IMAGES.arm64, [ANYWHERE_IMAGES.x64[0], ANYWHERE_IMAGES.x64[2], ANYWHERE_IMAGES.x64[4]]);
    assert.equal(ANYWHERE_IMAGES.x64[0], UBUNTU_IMAGE);
  });

  it('splits an image into the tag the words name and the digest the verdict line adds', () => {
    assert.deepEqual(imageWords(ANYWHERE_IMAGES.x64[2]), { tag: 'debian:12', digest: 'sha256:b67460dbc208490b4a9bc304fbf64bdbba683ac535343686e2fe5639eeffd9e6' });
  });
});

describe('the probes the images are asked', () => {
  it('has a probe for every program the Linux keys ship (the fetched lists, the manifest\'s provides and alsoChecks), so none is started without an answer to judge', async () => {
    const needs = await import(new URL('../apps/worker/src/tool-needs.ts', import.meta.url).href);
    const probed = new Set(PROBES.map((probe) => probe.cmd));
    for (const key of ['linux-x64', 'linux-arm64']) {
      const names = new Set([...shippedOf(key), ...needs.fetchedToolsFor(key)]);
      assert.ok(names.size > 10, key);
      for (const name of names) assert.ok(probed.has(name), `${key} ships ${name} and no probe asks for it`);
    }
  });

  it('is the lane\'s own list for a bundled folder (the programs of the Linux app), and adds only what the lane has no probe for', () => {
    assert.deepEqual(PROBES.map((probe) => probe.name), [...probesForBundle(PINS, 'linux'), ...EXTRA_PROBES].map((probe) => probe.name));
    assert.deepEqual(EXTRA_PROBES.map((probe) => probe.name), ['nona']);
    for (const name of ['gphoto2', 'perl', 'ffmpeg', 'rclone', 'hugin_executor']) assert.ok(PROBES.some((probe) => probe.name === name), name);
  });

  it('accepts the healthy answers of every shipped program (the table of this test is the lane\'s wording)', () => {
    assert.deepEqual(problemsOf(printed(healthyReport())), []);
  });
});

describe('extractionArgs', () => {
  const args = extractionArgs({ arch: 'x64', volume: VOLUME, name: EXTRACT });
  const at = (list, flag) => list[list.indexOf(flag) + 1];

  it('runs one container of the build image that reads its stdin: removed at its end, no network, no pull, named', () => {
    assert.deepEqual(args.slice(0, 9), ['run', '-i', '--rm', '--pull', 'never', '--network', 'none', '--name', EXTRACT]);
    assert.equal(args[args.indexOf(UBUNTU_IMAGE) + 1], 'sh');
    assert.equal(args[args.indexOf(UBUNTU_IMAGE) + 2], '-c');
  });

  it('mounts the fresh volume and nothing else: no bind mount, so no host path is named (the Jenkins node is a container that shares the host\'s Docker)', () => {
    const mounts = args.flatMap((arg, index) => (args[index - 1] === '--mount' ? [arg] : []));
    assert.deepEqual(mounts, [`type=volume,src=${VOLUME},dst=/aim`]);
    assert.ok(!args.includes('-v') && !args.includes('--volume'));
    assert.ok(!args.some((arg) => arg.includes('type=bind') || arg.includes(APPIMAGE) || arg.includes(CHECK_DIR)), 'no path of this machine reaches the daemon');
  });

  it('unpacks the tar on stdin into the volume, extracts the AppImage and puts the check program beside the worker\'s main.mjs, before anything else reads the tree', () => {
    const script = args.at(-1);
    assert.match(script, /set -eu/);
    assert.ok(script.indexOf('cd /aim') < script.indexOf('tar -xf -'), 'unpacked inside the volume');
    assert.ok(script.includes(`./${APPIMAGE_ENTRY} --appimage-extract`));
    assert.ok(script.includes(`mv ${CHECK_FILE} ${APP_DIR}/worker/dist/${CHECK_FILE}`));
    assert.ok(script.indexOf('tar -xf -') < script.indexOf('--appimage-extract') && script.indexOf('--appimage-extract') < script.indexOf(`mv ${CHECK_FILE}`));
    assert.ok(script.includes('chmod'), 'the user of the image runs reads what the root of this container wrote');
    assert.ok(!script.includes('/in/') && !script.includes('/check/'), 'nothing is read from a mounted folder any more');
  });

  it('adds --platform linux/arm64 for arm64 and nothing for x64, and never runs privileged', () => {
    assert.ok(!args.includes('--platform'));
    const arm = extractionArgs({ arch: 'arm64', volume: VOLUME, name: EXTRACT });
    assert.equal(at(arm, '--platform'), 'linux/arm64');
    for (const list of [args, arm]) assert.ok(!list.includes('--privileged'));
  });
});

describe('imageRunArgs', () => {
  const REF = ANYWHERE_IMAGES.x64[2];
  const spec = encodeSpec(specOf({ probes: PROBES, jpeg: Buffer.from('jpeg') }));
  const args = imageRunArgs({ arch: 'x64', image: REF, volume: VOLUME, name: `${VOLUME}-2`, spec });
  const at = (list, flag) => list[list.indexOf(flag) + 1];

  it('runs one removed container of the image with no network and no pull, as an ordinary user with nothing added', () => {
    assert.deepEqual(args.slice(0, 7), ['run', '--rm', '--pull', 'never', '--network', 'none', '--name']);
    assert.equal(args[7], `${VOLUME}-2`);
    assert.equal(at(args, '--user'), '1000:1000');
    assert.equal(at(args, '--cap-drop'), 'ALL');
    assert.equal(at(args, '--security-opt'), 'no-new-privileges');
    assert.ok(!args.includes('--privileged') && !args.includes('--cap-add') && !args.includes('--device'));
  });

  it('mounts only the extracted tree, read-only, and gives the user an empty HOME and a /tmp of their own', () => {
    const mounts = args.flatMap((arg, index) => (args[index - 1] === '--mount' ? [arg] : []));
    assert.deepEqual(mounts, [`type=volume,src=${VOLUME},dst=/aim,readonly`]);
    const tmpfs = args.flatMap((arg, index) => (args[index - 1] === '--tmpfs' ? [arg] : []));
    assert.equal(tmpfs.length, 2);
    const home = tmpfs.find((mount) => mount.startsWith('/home/aim:'));
    assert.ok(home?.includes('uid=1000') && home.includes('gid=1000'), 'HOME is owned by the user');
    assert.ok(tmpfs.some((mount) => mount.startsWith('/tmp:')));
    assert.ok(args.includes('HOME=/home/aim'));
    assert.ok(!args.includes('-v') && !args.includes('--volume'));
  });

  it('starts AIM\'s own Node from the extracted app on the check program beside main.mjs, with the spec as its one argument, after the image', () => {
    const image = args.indexOf(REF);
    assert.deepEqual(args.slice(image + 1), [`${APP_DIR}/node/bin/node`, `${APP_DIR}/worker/dist/${CHECK_FILE}`, spec]);
  });

  it('adds --platform linux/arm64 for arm64 only', () => {
    assert.ok(!args.includes('--platform'));
    assert.equal(at(imageRunArgs({ arch: 'arm64', image: REF, volume: VOLUME, name: 'n', spec }), '--platform'), 'linux/arm64');
  });

  it('carries the spec as base64 of one JSON document: the probes by name, command and arguments (no judgement), the date and the picture', () => {
    const decoded = JSON.parse(Buffer.from(spec, 'base64').toString());
    assert.deepEqual(Object.keys(decoded).toSorted(), ['date', 'jpeg', 'probes', 'timeoutMs']);
    assert.equal(decoded.date, EXIF_DATE);
    assert.equal(Buffer.from(decoded.jpeg, 'base64').toString(), 'jpeg');
    assert.deepEqual(decoded.probes.map((probe) => Object.keys(probe).toSorted()), PROBES.map(() => ['args', 'cmd', 'name']));
    assert.ok(decoded.timeoutMs > 0);
  });
});

describe('removalCommands', () => {
  it('removes the containers that were named, then the volume', () => {
    assert.deepEqual(removalCommands({ volume: VOLUME, names: [EXTRACT, `${VOLUME}-0`] }), [
      ['rm', '-f', EXTRACT],
      ['rm', '-f', `${VOLUME}-0`],
      ['volume', 'rm', '-f', VOLUME],
    ]);
  });
});

describe('pullArgs', () => {
  it('pulls the image by its digest, with nothing else for x64 and --platform linux/arm64 for arm64', () => {
    const image = ANYWHERE_IMAGES.x64[2];
    assert.deepEqual(pullArgs({ arch: 'x64', image }), ['pull', image]);
    assert.deepEqual(pullArgs({ arch: 'arm64', image }), ['pull', '--platform', 'linux/arm64', image]);
  });
});

/** The entries of a tar (ustar, as `writeTar` writes it) read back by the rules of the format: the checksum of every header is checked on the way. */
function readTar(buffer) {
  const field = (block, from, to) => {
    const text = block.toString('latin1', from, to);
    const end = text.indexOf('\0');
    return end < 0 ? text : text.slice(0, end);
  };
  const entries = [];
  let offset = 0;
  while (offset + 512 <= buffer.length && !buffer.subarray(offset, offset + 512).every((byte) => byte === 0)) {
    const block = buffer.subarray(offset, offset + 512);
    const sum = [...block].reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0);
    assert.equal(Number.parseInt(field(block, 148, 156), 8), sum, 'the checksum of the header');
    assert.equal(field(block, 257, 262), 'ustar');
    const size = Number.parseInt(field(block, 124, 135), 8);
    entries.push({ name: field(block, 0, 100), mode: Number.parseInt(field(block, 100, 107), 8), size, type: field(block, 156, 157), data: buffer.subarray(offset + 512, offset + 512 + size) });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return { entries, rest: buffer.subarray(offset) };
}

/** A Writable that keeps each chunk it is given, so the writes can be counted. */
function sink() {
  const chunks = [];
  const out = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(Buffer.from(chunk));
      done();
    },
  });
  return { out, chunks };
}

/** The bytes `writeTar` writes for `entries`, and the writes they came in. */
async function tarOf(entries, options) {
  const { out, chunks } = sink();
  await writeTar(out, entries, options);
  return { tar: Buffer.concat(chunks), chunks };
}

describe('writeTar', () => {
  it('writes each entry under its name and mode with its bytes, every entry on whole 512-byte blocks, and ends with two empty blocks', async () => {
    const big = Buffer.alloc(1025, 7);
    const { tar } = await tarOf([
      { name: 'app.AppImage', mode: 0o755, data: big },
      { name: 'check.mjs', mode: 0o644, data: Buffer.from('export {};\n') },
      { name: 'empty', mode: 0o600, data: Buffer.alloc(0) },
    ]);
    assert.equal(tar.length % 512, 0);
    const { entries, rest } = readTar(tar);
    assert.deepEqual(entries.map(({ name, mode, size, type }) => [name, mode, size, type]), [['app.AppImage', 0o755, 1025, '0'], ['check.mjs', 0o644, 11, '0'], ['empty', 0o600, 0, '0']]);
    assert.ok(entries[0].data.equals(big));
    assert.equal(entries[1].data.toString(), 'export {};\n');
    assert.equal(rest.length, 1024);
    assert.ok(rest.every((byte) => byte === 0));
  });

  it('owns every file by root and gives it no time of its own, so the same files always make the same bytes', async () => {
    const entries = [{ name: 'a', mode: 0o644, data: Buffer.from('a') }];
    const { tar } = await tarOf(entries);
    assert.equal(tar.toString('latin1', 108, 116), '0000000\0');
    assert.equal(tar.toString('latin1', 116, 124), '0000000\0');
    assert.equal(tar.toString('latin1', 136, 148), '00000000000\0');
    assert.ok((await tarOf(entries)).tar.equals(tar));
  });

  it('writes a file as a stream, never whole: one larger than the chunk reaches the destination in several writes, none larger than the chunk, and the bytes are the file\'s', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aim-anywhere-test-'));
    try {
      const file = path.join(dir, 'big.bin');
      const content = Buffer.alloc((3 * CHUNK_SIZE) + 10, 9);
      writeFileSync(file, content);
      const { tar, chunks } = await tarOf([{ name: 'app.AppImage', mode: 0o755, file }, { name: 'check.mjs', mode: 0o644, data: Buffer.from('x') }]);
      const dataWrites = chunks.filter((chunk) => chunk.length > 512);
      assert.ok(dataWrites.length >= 4, `the file came in ${dataWrites.length} writes`);
      assert.ok(chunks.every((chunk) => chunk.length <= CHUNK_SIZE), 'no write is larger than a chunk');
      const { entries } = readTar(tar);
      assert.ok(entries[0].data.equals(content));
      assert.equal(entries[1].data.toString(), 'x');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads a file only through the stream it is given: the same tar for a file that is only there as a stream', async () => {
    const opened = [];
    const options = {
      sizeOf: () => 10,
      open: (file) => {
        opened.push(file);
        return Readable.from([Buffer.from('01234'), Buffer.from('56789')]);
      },
    };
    const { tar, chunks } = await tarOf([{ name: 'f', mode: 0o644, file: '/nowhere/f' }], options);
    assert.deepEqual(opened, ['/nowhere/f']);
    assert.ok(chunks.length >= 4, 'header, two chunks, padding, the end');
    assert.equal(readTar(tar).entries[0].data.toString(), '0123456789');
  });

  it('keeps the destination open for the next entry: one stream carries every entry', async () => {
    const { out } = sink();
    await writeTar(out, [{ name: 'f', mode: 0o644, file: 'f' }], { sizeOf: () => 2, open: () => Readable.from([Buffer.from('ab')]) });
    assert.equal(out.writableEnded, false, 'the caller ends the stdin');
  });

  it('fails, writing nothing, for a name a ustar header cannot hold and for a file whose size cannot be read', async () => {
    const { out, chunks } = sink();
    await assert.rejects(() => writeTar(out, [{ name: 'ok', mode: 0o644, data: Buffer.alloc(0) }, { name: 'x'.repeat(101), mode: 0o644, data: Buffer.alloc(0) }]), /name/);
    await assert.rejects(() => writeTar(out, [{ name: '', mode: 0o644, data: Buffer.alloc(0) }]), /name/);
    await assert.rejects(() => writeTar(out, [{ name: 'f', mode: 0o644, file: 'f' }], { sizeOf: () => { throw new Error('ENOENT: no such file'); } }), /ENOENT/);
    assert.equal(chunks.length, 0);
  });

  it('fails, writing nothing, for a size the 12-byte size field of a header cannot hold (8 GiB and more), where a wrong header would be written without a word', async () => {
    const { out, chunks } = sink();
    await assert.rejects(() => writeTar(out, [{ name: 'f', mode: 0o644, file: 'f' }], { sizeOf: () => 2 ** 33 }), /size 8589934592 does not fit/);
    assert.equal(chunks.length, 0);
  });

  it('takes a size one byte below that bound, with exactly its eleven octal digits and the terminator in the header', async () => {
    const { out, chunks } = sink();
    const empty = { sizeOf: () => (2 ** 33) - 1, open: () => Readable.from([]) };
    await assert.rejects(() => writeTar(out, [{ name: 'f', mode: 0o644, file: 'f' }], empty), /gave 0 bytes/, 'the header is accepted; only the missing bytes fail it');
    assert.equal(chunks[0].toString('latin1', 124, 136), '77777777777\0');
  });

  it('pauses the file when its destination is slow: with each write held, one write is outstanding and the source has been read a few chunks ahead at most', async () => {
    const total = 20;
    let produced = 0;
    const source = new Readable({
      read() {
        if (produced === total) this.push(null);
        else {
          produced += 1;
          this.push(Buffer.alloc(CHUNK_SIZE, 1));
        }
      },
    });
    const held = [];
    let auto = false;
    let arrived;
    const next = () => new Promise((resolve) => {
      arrived = resolve;
    });
    const out = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, done) {
        if (auto) done();
        else {
          held.push(done);
          arrived?.();
        }
      },
    });
    const header = next();
    const writing = writeTar(out, [{ name: 'f', mode: 0o644, file: 'f' }], { sizeOf: () => total * CHUNK_SIZE, open: () => source });
    await header;
    assert.equal(held.length, 1, 'the header is the one write outstanding');
    assert.equal(produced, 0, 'the file is not touched before the header was taken');
    const firstChunk = next();
    held.shift()();
    await firstChunk;
    assert.equal(held.length, 1, 'one chunk outstanding, the destination has not taken it');
    assert.ok(produced <= 6, `the source was read ${produced} of ${total} chunks while the destination held its write`);
    auto = true;
    held.shift()();
    await writing;
    assert.equal(produced, total, 'the whole file went through once the destination was let go');
  });

  it('fails when the file gave more or fewer bytes than its size said (the tar would be wrong)', async () => {
    const shorter = { sizeOf: () => 10, open: () => Readable.from([Buffer.from('0123')]) };
    await assert.rejects(() => tarOf([{ name: 'f', mode: 0o644, file: 'f' }], shorter), /4 bytes.*10/);
  });
});

describe('tarEntries', () => {
  it('names the AppImage (executable, under a fixed name whatever its own name) and the check program, as files to stream', () => {
    assert.deepEqual(tarEntries({ appImage: '/out/AIM 1,0.AppImage', checkFile: '/tmp/x/aim-anywhere-check.mjs' }), [
      { name: APPIMAGE_ENTRY, mode: 0o755, file: '/out/AIM 1,0.AppImage' },
      { name: CHECK_FILE, mode: 0o644, file: '/tmp/x/aim-anywhere-check.mjs' },
    ]);
  });
});

/**
 * A fake of `docker run -i`: a child whose stdin keeps the writes it is given. It closes with `code` once its stdin ended, or at once when `early` is set (its stdin then fails every write, as a
 * pipe to a process that is gone does).
 */
function fakeChild({ code = 0, stderr = '', early = false, signal = null } = {}) {
  const writes = [];
  const child = new EventEmitter();
  // like a real process, it closes only once its stderr has ended (and, unless it left early, once its stdin did)
  const waiting = new Set(early ? ['stderr'] : ['stderr', 'stdin']);
  const ended = (what) => {
    waiting.delete(what);
    if (waiting.size === 0) child.emit('close', code, signal);
  };
  child.stdin = new Writable({
    write(chunk, _encoding, done) {
      if (early) done(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      else {
        writes.push(Buffer.from(chunk));
        done();
      }
    },
    final(done) {
      done();
      ended('stdin');
    },
  });
  child.stderr = Readable.from(stderr === '' ? [] : [Buffer.from(stderr)]);
  child.stderr.once('end', () => ended('stderr'));
  return { child, writes };
}

describe('streamExtraction', () => {
  const entries = [{ name: 'a', mode: 0o644, data: Buffer.from('hello') }];
  const ARGS = ['run', '-i', '--rm'];

  it('starts docker with the arguments, a piped stdin, the time bound, and gives the container the tar on its stdin', async () => {
    const { child, writes } = fakeChild();
    const started = [];
    const start = (command, args, options) => {
      started.push([command, args, options]);
      return child;
    };
    const result = await streamExtraction(start, { args: ARGS, entries, timeout: 99 });
    assert.deepEqual(result, { status: 0, stderr: '' });
    assert.deepEqual(started.map(([command, args]) => [command, args]), [['docker', ARGS]]);
    assert.equal(started[0][2].timeout, 99);
    assert.equal(started[0][2].stdio[0], 'pipe');
    assert.equal(readTar(Buffer.concat(writes)).entries[0].data.toString(), 'hello');
  });

  it('gives a file larger than the chunk to the container\'s stdin in more than one write', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aim-anywhere-test-'));
    try {
      const file = path.join(dir, 'big.bin');
      writeFileSync(file, Buffer.alloc((2 * CHUNK_SIZE) + 5, 1));
      const { child, writes } = fakeChild();
      await streamExtraction(() => child, { args: ARGS, entries: [{ name: 'app.AppImage', mode: 0o755, file }], timeout: 1 });
      assert.ok(writes.filter((chunk) => chunk.length > 512).length >= 3);
      assert.ok(writes.every((chunk) => chunk.length <= CHUNK_SIZE));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports the exit code and what docker said on stderr', async () => {
    const { child } = fakeChild({ code: 126, stderr: 'sh: 1: ./app.AppImage: Exec format error\n' });
    assert.deepEqual(await streamExtraction(() => child, { args: ARGS, entries, timeout: 1 }), { status: 126, stderr: 'sh: 1: ./app.AppImage: Exec format error\n' });
  });

  it('does not hang when the container ends before it read the tar: the exit code says why', async () => {
    const { child } = fakeChild({ code: 125, stderr: 'docker: no such image\n', early: true });
    const big = [{ name: 'a', mode: 0o644, data: Buffer.alloc(100_000) }];
    assert.deepEqual(await streamExtraction(() => child, { args: ARGS, entries: big, timeout: 1 }), { status: 125, stderr: 'docker: no such image\n' });
  });

  it('says the container was ended when it ran out of its bound (a signal, no exit code)', async () => {
    const { child } = fakeChild({ code: null, signal: 'SIGTERM' });
    const result = await streamExtraction(() => child, { args: ARGS, entries, timeout: 1 });
    assert.equal(result.status, null);
    assert.match(result.error.message, /SIGTERM/);
  });

  it('says what it could not read when the tar cannot be made, ends the container and does not wait for a tar that will not come', async () => {
    const { child } = fakeChild({ code: 1 });
    let killed = false;
    child.kill = () => {
      killed = true;
      return true;
    };
    const result = await streamExtraction(() => child, { args: ARGS, entries: [{ name: 'f', mode: 0o644, file: '/nowhere/f' }], timeout: 1 });
    assert.equal(result.status, null);
    assert.match(result.error.message, /ENOENT/);
    assert.ok(killed);
  });

  it('says docker could not start when the process cannot be made', async () => {
    const child = new EventEmitter();
    child.stdin = new Writable({ write: (_chunk, _encoding, done) => done() });
    child.stderr = Readable.from([]);
    process.nextTick(() => child.emit('error', Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' })));
    const result = await streamExtraction(() => child, { args: ARGS, entries, timeout: 1 });
    assert.equal(result.status, null);
    assert.match(result.error.message, /ENOENT/);
  });
});

describe('optionProblem and parseArgs', () => {
  const present = () => true;

  it('reads --appimage and --arch, resolving the file against the working folder; nothing is pulled unless --pull is given', () => {
    const parsed = parseArgs(['--appimage', 'dist/AIM.AppImage', '--arch', 'arm64'], path.resolve('/work'), present);
    assert.deepEqual(parsed, { options: { appimage: path.resolve('/work', 'dist/AIM.AppImage'), arch: 'arm64', pull: false } });
  });

  it('reads --pull as a flag with no value, wherever it stands', () => {
    for (const argv of [['--appimage', 'a.AppImage', '--arch', 'x64', '--pull'], ['--pull', '--appimage', 'a.AppImage', '--arch', 'x64'], ['--appimage', 'a.AppImage', '--pull', '--arch', 'x64']]) {
      assert.deepEqual(parseArgs(argv, path.resolve('/work'), present), { options: { appimage: path.resolve('/work', 'a.AppImage'), arch: 'x64', pull: true } }, argv.join(' '));
    }
    assert.match(parseArgs(['--appimage', 'a.AppImage', '--arch', '--pull'], '/work', present).error, /--arch needs a value, not the option --pull/);
  });

  it('refuses what is missing, unknown or absent with a sentence naming the option, before anything starts', () => {
    assert.match(parseArgs(['--arch', 'x64'], '/work', present).error, /--appimage is required/);
    assert.match(parseArgs(['--appimage', 'a.AppImage'], '/work', present).error, /--arch is required/);
    assert.match(parseArgs(['--appimage', 'a.AppImage', '--arch', 'mips'], '/work', present).error, /--arch must be x64 or arm64 \(got 'mips'\)/);
    assert.match(parseArgs(['--appimage', 'a.AppImage', '--arch', 'x64'], '/work', () => false).error, /--appimage .*a\.AppImage is not a file/);
    assert.match(parseArgs(['--appimage', 'a.AppImage', '--arch', 'x64', '--colour', 'red'], '/work', present).error, /unknown option --colour/);
    assert.match(parseArgs(['--appimage', 'a.AppImage', '--arch'], '/work', present).error, /--arch needs a value/);
    assert.match(parseArgs(['--arch', '--appimage', 'a.AppImage'], '/work', present).error, /--arch needs a value, not the option --appimage/);
    assert.match(parseArgs(['--appimage', '--arch', 'x64'], '/work', present).error, /--appimage needs a value, not the option --arch/);
  });

  it('takes any folder and file name: the file travels inside a tar under a fixed name, so no mount option or shell word carries its path', () => {
    assert.equal(optionProblem({ arch: 'x64', appimage: APPIMAGE }, present), undefined);
    for (const appimage of [path.resolve('a,b', 'AIM.AppImage'), path.resolve('out', 'AIM 1.AppImage'), path.resolve('out', "AIM'1.AppImage")]) {
      assert.equal(optionProblem({ arch: 'x64', appimage }, present), undefined, appimage);
    }
  });
});

describe('judgeImage', () => {
  it('passes a healthy image and says in words what it saw', () => {
    const judged = judgeImage(printed(healthyReport()), CTX);
    assert.deepEqual(judged.problems, []);
    assert.match(judged.summary, new RegExp(`node v${NODE_VERSION.replaceAll('.', '\\.')}`));
    assert.match(judged.summary, /3 modules/);
    assert.match(judged.summary, new RegExp(`${SHIPPED.length} programs`));
    assert.ok(judged.summary.includes(EXIF_DATE));
  });

  it('fails a Node that is not the manifest\'s Node, naming both versions', () => {
    const [problem, ...rest] = problemsOf(printed(healthyReport({ node: 'v22.1.0' })));
    assert.match(problem, /^node: .*v22\.1\.0/);
    assert.ok(problem.includes(NODE_VERSION));
    assert.deepEqual(rest, []);
  });

  it('fails a module that does not load, with the chain of messages it gave', () => {
    const report = broken((r) => Object.assign(r.modules.find((m) => m.name === 'sharp'), { status: 'fails', error: 'Cannot find native binding <- libvips-cpp.so.8: cannot open shared object file' }));
    assert.deepEqual(problemsOf(printed(report)), ['sharp: does not load (Cannot find native binding <- libvips-cpp.so.8: cannot open shared object file)']);
  });

  it('fails a module the document does not report, and an SQLite that does not answer 1 to SELECT 1', () => {
    const missing = broken((r) => r.modules.splice(2, 1));
    assert.deepEqual(problemsOf(printed(missing)), ['@node-rs/argon2: the check did not report it']);
    const wrong = broken((r) => {
      r.modules[0].answer = 2;
    });
    assert.match(problemsOf(printed(wrong))[0], /^better-sqlite3: .*answered 2.*SELECT 1/);
  });

  it('fails a listed program that has no probe, naming it (nothing may be started with no answer to judge)', () => {
    const report = broken((r) => r.shipped.push('mystery'));
    assert.ok(problemsOf(printed(report)).includes('mystery: is listed in shipped-programs.txt and has no probe to judge it by'));
  });

  it('fails a program that was not found in the bundled folder, and one found anywhere but there', () => {
    const missing = broken((r) => Object.assign(programOf(r, 'enblend'), { state: 'missing', status: undefined, out: undefined }));
    assert.deepEqual(problemsOf(printed(missing)), ['enblend: was not found in the bundled tools folder (it is listed as shipped, so PATH is never searched)']);
    const onPath = broken((r) => Object.assign(programOf(r, 'ffprobe'), { via: 'path', path: '/usr/bin/ffprobe' }));
    assert.match(problemsOf(printed(onPath))[0], /^ffprobe: .*found .*path.*\/usr\/bin\/ffprobe.*not .*bundled/);
    const refused = broken((r) => Object.assign(programOf(r, 'rclone'), { state: 'refused' }));
    assert.match(problemsOf(printed(refused))[0], /^rclone: /);
  });

  it('fails a program whose output holds the loader\'s "error while loading shared libraries", whatever its probe says (exit 127, or exit 0 with a matching answer)', () => {
    const line = 'ffmpeg: error while loading shared libraries: libx264.so.163: cannot open shared object file';
    const dead = broken((r) => Object.assign(programOf(r, 'ffmpeg'), { status: 127, out: line }));
    const [problem, ...rest] = problemsOf(printed(dead));
    assert.ok(problem.startsWith('ffmpeg: ') && problem.includes(LOADER_ERROR) && problem.includes('libx264.so.163'), problem);
    assert.deepEqual(rest, []);
    const quiet = broken((r) => Object.assign(programOf(r, 'enfuse'), { status: 0, out: `enfuse 4.2\n${LOADER_ERROR}: libz.so.1` }));
    assert.ok(problemsOf(printed(quiet))[0].startsWith('enfuse: ') && problemsOf(printed(quiet))[0].includes(LOADER_ERROR));
    assert.equal(LOADER_ERROR, 'error while loading shared libraries');
  });

  it('fails a program that exits non-zero or answers something else, in the lane\'s own words', () => {
    const exits = broken((r) => Object.assign(programOf(r, 'cpfind'), { status: 3, out: 'boom' }));
    assert.deepEqual(problemsOf(printed(exits)), ['cpfind: exited 3']);
    const wrongPin = broken((r) => Object.assign(programOf(r, 'rclone'), { out: 'rclone v0.0.1' }));
    assert.match(problemsOf(printed(wrongPin))[0], /^rclone: answered something else than expected: rclone v0\.0\.1/);
    const noDrivers = broken((r) => Object.assign(programOf(r, 'gphoto2'), { out: 'Number of supported cameras: 0' }));
    assert.match(problemsOf(printed(noDrivers))[0], /^gphoto2: answered something else/);
    const ended = broken((r) => Object.assign(programOf(r, 'dnglab'), { status: null, signal: 'SIGSEGV', out: '' }));
    assert.match(problemsOf(printed(ended))[0], /^dnglab: exited by SIGSEGV/);
    const noStart = broken((r) => Object.assign(programOf(r, 'restic'), { status: null, errorCode: 'EACCES', errorMessage: 'spawn EACCES', out: '' }));
    assert.match(problemsOf(printed(noStart))[0], /^restic: .*EACCES/);
  });

  it('accepts the exit code 255 of hugin_executor, which exits so for its help', () => {
    const report = broken((r) => Object.assign(programOf(r, 'hugin_executor'), { status: 255, out: 'usage' }));
    assert.deepEqual(problemsOf(printed(report)), []);
  });

  describe('nona, which the lane has no probe for', () => {
    const nona = EXTRA_PROBES.find((probe) => probe.name === 'nona');

    it('asks for its help and accepts an answer that names the program, and nothing else', () => {
      assert.deepEqual(nona.args, ['-h']);
      assert.equal(nona.expect('nona: stitch a panorama image'), true);
      assert.equal(nona.expect('Usage: something else entirely'), false);
    });

    it('passes when it prints its name and exits 0 or 255', () => {
      for (const status of [0, 255]) {
        const report = broken((r) => Object.assign(programOf(r, 'nona'), { status, out: 'nona: stitch a panorama image' }));
        assert.deepEqual(problemsOf(printed(report)), [], `exit ${status}`);
      }
    });

    it('fails a wrong answer, naming the program and what it printed', () => {
      const report = broken((r) => Object.assign(programOf(r, 'nona'), { out: 'Usage: pano13' }));
      assert.deepEqual(problemsOf(printed(report)), ['nona: answered something else than expected: Usage: pano13']);
    });

    it('fails an exit outside 0 and 255, and a program killed by a signal', () => {
      const exits = broken((r) => Object.assign(programOf(r, 'nona'), { status: 1, out: 'nona: usage' }));
      assert.deepEqual(problemsOf(printed(exits)), ['nona: exited 1']);
      const killed = broken((r) => Object.assign(programOf(r, 'nona'), { status: null, signal: 'SIGSEGV', out: '' }));
      assert.match(problemsOf(printed(killed))[0], /^nona: exited by SIGSEGV/);
    });
  });

  it('fails a shipped list that is not the manifest\'s: each program the app leaves out, and each one the manifest does not know', () => {
    const shortened = broken((r) => {
      r.shipped = r.shipped.filter((name) => name !== 'gphoto2' && name !== 'nona');
      r.programs = r.programs.filter((program) => program.cmd !== 'gphoto2' && program.cmd !== 'nona');
    });
    assert.deepEqual(problemsOf(printed(shortened)), [
      "gphoto2: the tools manifest ships it for this key and the app's shipped-programs.txt does not list it",
      "nona: the tools manifest ships it for this key and the app's shipped-programs.txt does not list it",
    ]);
    const extra = broken((r) => {
      r.shipped.push('rclone-extra');
      r.programs.push({ name: 'rclone', cmd: 'rclone-extra', state: 'answered' });
    });
    const problems = problemsOf(printed(extra));
    assert.ok(problems.includes("rclone-extra: is listed in the app's shipped-programs.txt and the tools manifest does not ship it for this key"), problems.join('\n'));
  });

  it('works out the manifest\'s shipped programs from the tools it ships and the worker\'s fetched list', () => {
    const manifest = { platforms: { 'linux-x64': { tools: { a: { ships: true, provides: ['one', 'two'], alsoChecks: ['three'] }, b: { ships: false, provides: ['skipped'] } } } } };
    assert.deepEqual(expectedShipped(manifest, 'linux-x64', ['two', 'four']), ['four', 'one', 'three', 'two']);
    assert.deepEqual(expectedShipped(MANIFEST, 'linux-x64', []), SHIPPED);
  });

  it('fails an empty list of shipped programs (a folder with no record would pass with nothing asked)', () => {
    const report = healthyReport({ shipped: [] });
    assert.match(problemsOf(printed(report))[0], /^shipped-programs\.txt: lists no program/);
  });

  it('fails an ExifTool that does not read the date back, one that ran on another Perl, one with no process and one that failed to start', () => {
    const other = broken((r) => {
      r.exiftool.readBack = '2020:01:01 00:00:00';
    });
    assert.match(problemsOf(printed(other))[0], /^exiftool: .*2020:01:01 00:00:00.*2026:10:23 14:30:12/);
    const system = broken((r) => {
      r.exiftool.processes = [{ pid: 9, exe: '/usr/bin/perl' }];
    });
    assert.match(problemsOf(printed(system))[0], /^exiftool: .*process 9.*\/usr\/bin\/perl.*not the shipped perl/);
    const none = broken((r) => {
      r.exiftool.processes = [];
    });
    assert.match(problemsOf(printed(none))[0], /^exiftool: .*no ExifTool process/);
    const failed = broken((r) => {
      r.exiftool = { state: 'fails', error: "ExifTool cannot start: the app's own Perl is missing" };
    });
    assert.deepEqual(problemsOf(printed(failed)), ["exiftool: cannot start (ExifTool cannot start: the app's own Perl is missing)"]);
  });

  it('names the program "node" when the document is missing and the first lines hold the loader\'s error (AIM\'s own Node could not load a library)', () => {
    const result = { status: 127, stdout: '', stderr: `/aim/squashfs-root/resources/aim/node/bin/node: ${LOADER_ERROR}: libstdc++.so.6: cannot open shared object file\n` };
    const [problem, ...rest] = problemsOf(result);
    assert.ok(problem.startsWith('node: ') && problem.includes(LOADER_ERROR) && problem.includes('libstdc++.so.6'), problem);
    assert.deepEqual(rest, []);
  });

  it('names the first lines of what was printed when the document is missing or does not parse', () => {
    const [problem] = problemsOf({ status: 0, stdout: 'line one\nline two\nline three\nline four\n', stderr: 'warning here\n' });
    assert.ok(problem.startsWith('node: printed no document'), problem);
    for (const text of ['line one', 'line two', 'line three', 'warning here']) assert.ok(problem.includes(text), text);
    assert.ok(!problem.includes('line four'), 'only the first lines are named');
    assert.match(problemsOf({ status: 1, stdout: '', stderr: '' })[0], /^node: printed no document \(exit 1\)/);
  });

  it('says what docker said when the container never started or never finished', () => {
    assert.match(problemsOf({ status: 125, stdout: '', stderr: 'docker: Error response from daemon: image platform (linux/amd64) does not match the requested one\n' })[0], /^node: .*exit 125.*does not match the requested/);
    assert.match(problemsOf({ status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawnSync docker ETIMEDOUT'), { code: 'ETIMEDOUT' }) })[0], /^node: .*did not finish.*ETIMEDOUT/);
    assert.match(problemsOf({ status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawnSync docker ENOENT'), { code: 'ENOENT' }) })[0], /^node: .*docker could not start.*ENOENT/);
  });

  it('names an output past the buffer as that, with no claim about docker', () => {
    const [problem, ...rest] = problemsOf({ status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawnSync docker ENOBUFS'), { code: 'ENOBUFS' }) });
    assert.match(problem, /^node: printed more than 16 MiB/);
    assert.doesNotMatch(problem, /docker could not start/);
    assert.deepEqual(rest, []);
    assert.equal(MAX_BUFFER, 16 * 1024 * 1024);
  });

  it('lists every problem of one image, not the first only', () => {
    const report = broken((r) => {
      r.node = 'v1.0.0';
      Object.assign(programOf(r, 'ffmpeg'), { status: 127, out: `${LOADER_ERROR}: libx.so` });
      r.exiftool.readBack = 'x';
    });
    assert.deepEqual(problemsOf(printed(report)).map((problem) => problem.split(':')[0]), ['node', 'ffmpeg', 'exiftool']);
  });
});

describe('imageLine', () => {
  const REF = ANYWHERE_IMAGES.x64[3];

  it('says ok with the image by tag and digest and what was seen', () => {
    const line = imageLine(REF, [], 'node v24.22.3, 3 modules');
    assert.ok(line.startsWith('ok') && line.includes('debian:13') && line.includes('sha256:db311a288aef') && line.includes('node v24.22.3'));
    assert.ok(!line.includes('\n'));
  });

  it('says FAILED with the image by tag and digest and every problem, each naming its program, on one line', () => {
    const line = imageLine(REF, ['ffmpeg: exited 127', 'gphoto2: answered something else'], 'x');
    assert.ok(line.startsWith('FAILED') && line.includes(REF) && line.includes('ffmpeg: exited 127') && line.includes('gphoto2: answered something else'));
    assert.ok(!line.includes('\n'));
  });
});

/**
 * A fake `docker`: records every call (`[command, ...args]`), answers `image inspect` from `missing`, ends the extraction with `extractStatus` and answers the run of each image from
 * `results` (by the image of the run) or with a healthy document. `explode` makes the run of that image throw. A `docker pull` makes its image present, unless `pullFails` names it.
 */
function fakeWorld({ arch = 'x64', missing = [], extractStatus = 0, results = {}, explode, buildFails = false, noDir = false, timeouts = false, pullFails, extractError } = {}) {
  const calls = [];
  const logs = [];
  const removed = [];
  const optionsOfRuns = [];
  const optionsOfPulls = [];
  const extractions = [];
  const absent = new Set(missing);
  const images = ANYWHERE_IMAGES[arch];
  /** What docker answers to a pull: the image is here afterwards, unless it is the one that fails. */
  const answerPull = (args, options) => {
    optionsOfPulls.push(options);
    if (args.at(-1) === pullFails) return { status: 1, stdout: '', stderr: 'Error response from daemon: pull access denied\n' };
    absent.delete(args.at(-1));
    return { status: 0, stdout: '', stderr: '' };
  };
  const deps = {
    id: ID,
    log: (line) => logs.push(line),
    extract: ({ args, entries, timeout }) => {
      calls.push(['docker', ...args]);
      optionsOfRuns.push({ timeout });
      extractions.push(entries);
      if (extractError !== undefined) return Promise.resolve({ status: null, stderr: '', error: extractError });
      return Promise.resolve({ status: extractStatus, stderr: extractStatus === 0 ? '' : 'sh: 1: ./app.AppImage: Exec format error\n' });
    },
    probes: PROBES,
    expectedNode: NODE_VERSION,
    jpeg: Buffer.from('jpeg'),
    removeDir: (dir) => {
      removed.push(dir);
      return Promise.resolve();
    },
    expectedShipped: SHIPPED,
    makeDir: () => {
      calls.push(['make-dir']);
      if (noDir) return Promise.reject(new Error('no space for a folder'));
      return Promise.resolve(CHECK_DIR);
    },
    buildCheck: (dir) => {
      calls.push(['build-check', dir]);
      if (buildFails) return Promise.reject(new Error('tsup could not build the check program'));
      return Promise.resolve({ dir, file: path.join(dir, CHECK_FILE) });
    },
    runSync: (command, args, options) => {
      calls.push([command, ...args]);
      if (args[0] === 'run') optionsOfRuns.push(options);
      if (args[0] === 'image' && args[1] === 'inspect') return { status: absent.has(args[2]) ? 1 : 0, stdout: '', stderr: '' };
      if (args[0] === 'pull') return answerPull(args, options);
      if (args[0] === 'run') {
        const image = images.find((ref) => args.includes(ref));
        if (explode === image) throw new Error('docker vanished');
        if (timeouts) return { status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawnSync docker ETIMEDOUT'), { code: 'ETIMEDOUT' }) };
        return results[image] ?? printed(healthyReport());
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  };
  return { calls, logs, removed, optionsOfRuns, optionsOfPulls, extractions, deps };
}
const verbs = (calls, ...verb) => calls.filter((call) => call[0] === 'docker' && verb.every((word, index) => call[index + 1] === word));
const runsOf = (calls) => verbs(calls, 'run');

describe('proveAnywhere', () => {
  const O = { arch: 'x64', appimage: APPIMAGE };

  it('checks every image is here, builds the check program, makes the volume, extracts once, runs each image in order and removes everything', async () => {
    const { calls, deps, logs, removed } = fakeWorld();
    const result = await proveAnywhere(O, deps);
    assert.equal(result.ok, true);
    assert.deepEqual(result.results.map((entry) => entry.image), ANYWHERE_IMAGES.x64);
    assert.deepEqual(
      calls.slice(0, 6),
      ANYWHERE_IMAGES.x64.map((ref) => ['docker', 'image', 'inspect', ref]),
      'the six images are looked for first, each once (the build image is the first of them)',
    );
    assert.deepEqual(calls[6], ['make-dir']);
    assert.deepEqual(calls[7], ['build-check', CHECK_DIR]);
    assert.deepEqual(calls[8], ['docker', 'volume', 'create', VOLUME]);
    assert.deepEqual(calls[9], ['docker', ...extractionArgs({ arch: 'x64', volume: VOLUME, name: EXTRACT })]);
    assert.equal(runsOf(calls).length, 7, 'one extraction and six images');
    assert.deepEqual(removed, [CHECK_DIR]);
    assert.equal(logs.filter((line) => line.startsWith('ok')).length, 6);
  });

  it('streams the AppImage and the check program to the extraction container, within a time bound, and gives no other container a stdin', async () => {
    const { deps, optionsOfRuns, extractions } = fakeWorld();
    await proveAnywhere(O, deps);
    assert.deepEqual(extractions, [tarEntries({ appImage: APPIMAGE, checkFile: path.join(CHECK_DIR, CHECK_FILE) })]);
    assert.equal(typeof optionsOfRuns[0].timeout, 'number');
    for (const options of optionsOfRuns.slice(1)) assert.equal(options.input, undefined);
  });

  it('stops with the reason when the AppImage cannot be read into the container, runs no image and still removes the volume, the container and the folder', async () => {
    const { calls, deps, removed } = fakeWorld({ extractError: new Error('ENOENT: no such file or directory, stat the AppImage') });
    await assert.rejects(() => proveAnywhere(O, deps), /the extraction of .*could not be done: ENOENT/);
    assert.equal(runsOf(calls).length, 1);
    assert.deepEqual(calls.slice(-2), [['docker', 'rm', '-f', EXTRACT], ['docker', 'volume', 'rm', '-f', VOLUME]]);
    assert.deepEqual(removed, [CHECK_DIR]);
  });

  it('runs the images in the order of the list, each with the volume and the spec of the probes', async () => {
    const { calls, deps } = fakeWorld();
    await proveAnywhere(O, deps);
    const spec = encodeSpec(specOf({ probes: PROBES, jpeg: Buffer.from('jpeg') }));
    const imageRuns = runsOf(calls).slice(1);
    assert.deepEqual(
      imageRuns.map((call) => call.slice(1)),
      ANYWHERE_IMAGES.x64.map((image, index) => imageRunArgs({ arch: 'x64', image, volume: VOLUME, name: `${VOLUME}-${index}`, spec })),
    );
  });

  it('removes the containers and the volume at the end, in the order the commands are given', async () => {
    const { calls, deps } = fakeWorld();
    await proveAnywhere(O, deps);
    const names = [EXTRACT, ...ANYWHERE_IMAGES.x64.map((image, index) => `${VOLUME}-${index}`)];
    assert.deepEqual(calls.slice(-(names.length + 1)), removalCommands({ volume: VOLUME, names }).map((args) => ['docker', ...args]));
  });

  it('removes the volume it made even when the log line after the volume\'s making throws', async () => {
    const { calls, deps } = fakeWorld();
    deps.log = (line) => {
      if (line.startsWith('extracting')) throw new Error('the log broke');
    };
    await assert.rejects(proveAnywhere(O, deps), /the log broke/);
    assert.deepEqual(calls.slice(-2), removalCommands({ volume: VOLUME, names: [EXTRACT] }).map((args) => ['docker', ...args]));
  });

  it('runs every image after one failed, names the failed image by tag and digest and the program, and says not ok', async () => {
    const dead = ANYWHERE_IMAGES.x64[4];
    const report = broken((r) => Object.assign(programOf(r, 'ffmpeg'), { status: 127, out: `${LOADER_ERROR}: libx264.so.163` }));
    const { calls, deps, logs } = fakeWorld({ results: { [dead]: printed(report) } });
    const result = await proveAnywhere(O, deps);
    assert.equal(result.ok, false);
    assert.equal(runsOf(calls).length, 7, 'the images after the failed one still ran');
    const failed = logs.filter((line) => line.startsWith('FAILED'));
    assert.equal(failed.length, 1);
    assert.ok(failed[0].includes(dead) && failed[0].includes('fedora:latest') && failed[0].includes('ffmpeg: ') && failed[0].includes(LOADER_ERROR));
    assert.equal(logs.filter((line) => line.startsWith('ok')).length, 5);
    assert.deepEqual(calls.at(-1), ['docker', 'volume', 'rm', '-f', VOLUME], 'the volume goes after a red run');
  });

  it('runs the three arm64 images with --platform linux/arm64, extraction included', async () => {
    const { calls, deps } = fakeWorld({ arch: 'arm64' });
    const arm = { arch: 'arm64', appimage: path.resolve('aim-out', 'AIM-1.20.0-linux-arm64.AppImage') };
    const result = await proveAnywhere(arm, { ...deps, id: ID });
    assert.equal(result.ok, true);
    const volume = `aim-anywhere-arm64-${ID}`;
    assert.equal(runsOf(calls).length, 4);
    for (const call of runsOf(calls)) assert.equal(call[call.indexOf('--platform') + 1], 'linux/arm64');
    assert.ok(calls.some((call) => call[1] === 'volume' && call[2] === 'create' && call[3] === volume));
    assert.deepEqual(result.results.map((entry) => entry.image), ANYWHERE_IMAGES.arm64);
  });

  it('fails at once, before anything is built or made, naming the one docker pull command for each image that is not here (arm64 with its platform)', async () => {
    const missing = [ANYWHERE_IMAGES.x64[1], ANYWHERE_IMAGES.x64[5]];
    const { calls, deps } = fakeWorld({ missing });
    await assert.rejects(
      () => proveAnywhere(O, deps),
      (error) => missing.every((ref) => error.message.includes(`docker pull ${ref}`)) && !error.message.includes(`docker pull ${ANYWHERE_IMAGES.x64[0]}`),
    );
    assert.ok(!calls.some((call) => call[0] === 'make-dir' || call[0] === 'build-check' || call[1] === 'volume' || call[1] === 'run'));
    const world = fakeWorld({ arch: 'arm64', missing: [ANYWHERE_IMAGES.arm64[1]] });
    await assert.rejects(() => proveAnywhere({ arch: 'arm64', appimage: APPIMAGE }, world.deps), (error) => error.message.includes(`docker pull --platform linux/arm64 ${ANYWHERE_IMAGES.arm64[1]}`));
  });

  it('never pulls: no call of a run or a start carries a pull of its own', async () => {
    const { calls, deps } = fakeWorld();
    await proveAnywhere(O, deps);
    assert.equal(verbs(calls, 'pull').length, 0);
    for (const call of runsOf(calls)) assert.equal(call[call.indexOf('--pull') + 1], 'never');
  });

  describe('with --pull', () => {
    it('pulls each image that is not here by its digest, once, before anything else is made, and skips the ones that are here', async () => {
      const missing = [ANYWHERE_IMAGES.x64[1], ANYWHERE_IMAGES.x64[5]];
      const { calls, deps, optionsOfPulls } = fakeWorld({ missing });
      const result = await proveAnywhere({ ...O, pull: true }, deps);
      assert.equal(result.ok, true);
      assert.deepEqual(verbs(calls, 'pull'), missing.map((ref) => ['docker', ...pullArgs({ arch: 'x64', image: ref })]));
      const made = calls.findIndex((call) => call[0] === 'make-dir');
      assert.ok(verbs(calls, 'pull').every((call) => calls.indexOf(call) < made), 'every pull comes before the first thing made');
      for (const ref of missing) {
        const pulled = calls.findIndex((call) => call[1] === 'pull' && call.at(-1) === ref);
        assert.deepEqual(calls[pulled - 1], ['docker', 'image', 'inspect', ref], 'the image is looked for just before its pull');
      }
      assert.equal(optionsOfPulls.length, 2);
      for (const options of optionsOfPulls) assert.equal(typeof options.timeout, 'number');
    });

    it('pulls nothing when every image is here', async () => {
      const { calls, deps } = fakeWorld();
      await proveAnywhere({ ...O, pull: true }, deps);
      assert.equal(verbs(calls, 'pull').length, 0);
      assert.equal(verbs(calls, 'image', 'inspect').length, 6 + 6, 'once to decide the pull, once for the check that none is missing');
    });

    it('pulls the arm64 images with --platform linux/arm64', async () => {
      const missing = [ANYWHERE_IMAGES.arm64[1]];
      const { calls, deps } = fakeWorld({ arch: 'arm64', missing });
      const arm = { arch: 'arm64', appimage: APPIMAGE, pull: true };
      const result = await proveAnywhere(arm, deps);
      assert.equal(result.ok, true);
      assert.deepEqual(verbs(calls, 'pull'), [['docker', 'pull', '--platform', 'linux/arm64', missing[0]]]);
    });

    it('fails at once with the words of docker when a pull fails: nothing is built or made, and the next image is not pulled', async () => {
      const missing = [ANYWHERE_IMAGES.x64[1], ANYWHERE_IMAGES.x64[2]];
      const { calls, deps } = fakeWorld({ missing, pullFails: missing[0] });
      await assert.rejects(() => proveAnywhere({ ...O, pull: true }, deps), (error) => error.message.includes(`docker pull ${missing[0]} ended with exit 1`) && error.message.includes('pull access denied'));
      assert.equal(verbs(calls, 'pull').length, 1);
      assert.ok(!calls.some((call) => call[0] === 'make-dir' || call[0] === 'build-check' || call[1] === 'volume' || call[1] === 'run'));
    });

    it('still ends a run whose image is missing after the pulls with the one pull command that fixes it', async () => {
      const { deps } = fakeWorld({ missing: [ANYWHERE_IMAGES.x64[3]] });
      const stuck = { ...deps, runSync: (command, args, options) => (args[0] === 'pull' ? { status: 0, stdout: '', stderr: '' } : deps.runSync(command, args, options)) };
      await assert.rejects(() => proveAnywhere({ ...O, pull: true }, stuck), (error) => error.message.includes(`docker pull ${ANYWHERE_IMAGES.x64[3]}`));
    });
  });

  it('stops after a failed extraction with the words of the container, runs no image and still removes the volume and the container', async () => {
    const { calls, deps, removed } = fakeWorld({ extractStatus: 126 });
    await assert.rejects(() => proveAnywhere(O, deps), /the extraction of .*AIM-1\.20\.0-linux-x86_64\.AppImage ended with exit 126.*Exec format error/);
    assert.equal(runsOf(calls).length, 1);
    assert.deepEqual(calls.slice(-2), [['docker', 'rm', '-f', EXTRACT], ['docker', 'volume', 'rm', '-f', VOLUME]]);
    assert.deepEqual(removed, [CHECK_DIR]);
  });

  it('removes the volume and every container that was named when a docker call throws in the middle of the images', async () => {
    const { calls, deps, removed } = fakeWorld({ explode: ANYWHERE_IMAGES.x64[2] });
    await assert.rejects(() => proveAnywhere(O, deps), /docker vanished/);
    const names = [EXTRACT, `${VOLUME}-0`, `${VOLUME}-1`, `${VOLUME}-2`];
    assert.deepEqual(calls.slice(-(names.length + 1)), removalCommands({ volume: VOLUME, names }).map((args) => ['docker', ...args]));
    assert.deepEqual(removed, [CHECK_DIR]);
  });

  it('stops before any container when the check program cannot be built, and still removes the folder it was to be built in', async () => {
    const { calls, deps, removed } = fakeWorld({ buildFails: true });
    await assert.rejects(() => proveAnywhere(O, deps), /tsup could not build the check program/);
    assert.ok(!calls.some((call) => call[1] === 'volume' || call[1] === 'run' || call[1] === 'rm'));
    assert.deepEqual(removed, [CHECK_DIR]);
  });

  it('has no folder to remove when the folder itself could not be made, and starts nothing', async () => {
    const { calls, deps, removed } = fakeWorld({ noDir: true });
    await assert.rejects(() => proveAnywhere(O, deps), /no space for a folder/);
    assert.ok(!calls.some((call) => call[0] === 'build-check' || call[1] === 'volume' || call[1] === 'run'));
    assert.deepEqual(removed, []);
  });

  it('gives every image run a buffer of 16 MiB and a time bound, so a long document is read whole', async () => {
    const { deps, optionsOfRuns } = fakeWorld();
    await proveAnywhere(O, deps);
    const imageRuns = optionsOfRuns.slice(1);
    assert.equal(imageRuns.length, 6);
    for (const options of imageRuns) assert.deepEqual([options.maxBuffer, typeof options.timeout], [MAX_BUFFER, 'number']);
  });

  it('judges the manifest\'s list as well as the app\'s own: a program the app leaves out fails every image', async () => {
    const short = (report) => ({ ...report, shipped: report.shipped.filter((name) => name !== 'gphoto2'), programs: report.programs.filter((program) => program.cmd !== 'gphoto2') });
    const world = fakeWorld({ results: Object.fromEntries(ANYWHERE_IMAGES.x64.map((image) => [image, printed(short(healthyReport()))])) });
    const result = await proveAnywhere(O, world.deps);
    assert.equal(result.ok, false);
    assert.ok(result.results.every((entry) => entry.problems.some((problem) => problem.startsWith('gphoto2: '))));
  });

  it('judges an image whose container did not finish as a failure of that image and goes on with the next', async () => {
    const { deps, logs } = fakeWorld({ timeouts: true });
    const result = await proveAnywhere(O, deps);
    assert.equal(result.ok, false);
    assert.equal(logs.filter((line) => line.startsWith('FAILED') && line.includes('did not finish')).length, 6);
  });
});

describe('the real seams of the run', () => {
  it('hands every docker call the 16 MiB buffer: a spawn that is given none gets it', () => {
    const seen = [];
    const spawn = bufferedSpawnSync((command, args, options) => {
      seen.push([command, args, options]);
      return { status: 0 };
    });
    spawn('docker', ['info'], { timeout: 5, stdio: 'ignore' });
    assert.deepEqual(seen, [['docker', ['info'], { timeout: 5, stdio: 'ignore', maxBuffer: MAX_BUFFER }]]);
  });

  it('starts a process from the repository with the environment and the call\'s own options (the stdin pipe, the time bound)', () => {
    const seen = [];
    const spawn = (command, args, options) => {
      seen.push([command, args, options]);
      return { pid: 1 };
    };
    const env = { PATH: '/bin' };
    const stdio = ['pipe', 'ignore', 'pipe'];
    assert.deepEqual(hostStart(spawn, '/repo', env)('docker', ['run', '-i'], { stdio, timeout: 9 }), { pid: 1 });
    assert.deepEqual(seen, [['docker', ['run', '-i'], { cwd: '/repo', env, stdio, timeout: 9 }]]);
  });

  it('makes the folder of the check program under the temp folder and remembers it for a stop signal', async () => {
    const tracked = { dir: undefined };
    const dir = await makeCheckFolder(tracked);
    try {
      assert.equal(tracked.dir, dir);
      assert.ok(existsSync(dir));
      assert.ok(path.basename(dir).startsWith('aim-anywhere-check-'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the build of the check program', () => {
  it('uses the worker\'s own bundler options but its own entry and folder: nothing is cleaned, nothing is copied afterwards', async () => {
    const config = await loadWorkerConfig(ROOT);
    const options = checkBuildOptions(config, { entry: path.join(ROOT, 'scripts', 'appimage-anywhere-check.mjs'), outDir: path.resolve('built') });
    for (const key of ['format', 'platform', 'target', 'noExternal', 'external', 'banner', 'outExtension']) assert.deepEqual(options[key], config[key], key);
    assert.deepEqual(options.entry, { [path.parse(CHECK_FILE).name]: path.join(ROOT, 'scripts', 'appimage-anywhere-check.mjs') });
    assert.equal(options.outDir, path.resolve('built'));
    assert.equal(options.clean, false);
    assert.equal(options.onSuccess, undefined);
    assert.equal(options.config, false, 'tsup is not asked to read a configuration file of its own');
    assert.ok(options.external.includes('better-sqlite3') && options.external.includes('exiftool-vendored') && options.noExternal.includes('@aim/core'));
  });

  it('finds the worker\'s bundler from the worker\'s own folder, not from the scripts\' or the root', async () => {
    const build = await loadWorkerBuild(ROOT);
    assert.equal(typeof build, 'function');
  });

  it('hands the options to the bundler and names the file it made; fails when the bundler made none', async () => {
    const seen = [];
    const made = new Set();
    const deps = {
      loadBuild: () => Promise.resolve((options) => {
        seen.push(options);
        return Promise.resolve();
      }),
      loadConfig: () => Promise.resolve({ format: ['esm'], entry: { main: 'x' }, outDir: 'dist', clean: true, onSuccess: () => undefined, external: ['sharp'], noExternal: ['@aim/core'], platform: 'node' }),
      exists: (file) => made.has(file),
    };
    const outDir = path.resolve('built-out');
    made.add(path.join(outDir, CHECK_FILE));
    const result = await buildCheckProgram({ root: ROOT, outDir }, deps);
    assert.deepEqual(result, { dir: outDir, file: path.join(outDir, CHECK_FILE) });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].outDir, outDir);
    made.clear();
    await assert.rejects(() => buildCheckProgram({ root: ROOT, outDir }, deps), /made no .*aim-anywhere-check\.mjs/);
  });

  describe('for real', () => {
    let dir;
    let text;
    before(async () => {
      dir = mkdtempSync(path.join(tmpdir(), 'aim-anywhere-build-'));
      const made = await buildCheckProgram({ root: ROOT, outDir: dir });
      text = readFileSync(made.file, 'utf8');
    });
    after(() => rmSync(dir, { recursive: true, force: true }));

    it('makes one ES module beside nothing else of the worker, with the worker\'s own resolver and ExifTool options inside it', () => {
      assert.ok(text.includes('shipped-programs.txt'), 'the worker\'s resolver is bundled in');
      assert.ok(text.includes('ShippedPerlMissing'), 'the worker\'s exiftoolOptionsFor is bundled in');
      assert.ok(text.includes('createToolResolver'));
    });

    it('leaves the natives and ExifTool to be found beside main.mjs at run time, and bundles @aim/core in as the worker does', () => {
      assert.match(text, /from ["']exiftool-vendored["']/);
      assert.doesNotMatch(text, /from ["']@aim\/core/);
      assert.match(text, /__aimCreateRequire/, 'the worker\'s require banner is there');
    });
  });
});

describe('the check program\'s source', () => {
  const source = readFileSync(path.join(import.meta.dirname, 'appimage-anywhere-check.mjs'), 'utf8');

  it('never starts a program by a bare name: every program is started by the path the resolver found', () => {
    assert.doesNotMatch(source, /spawnSync\(\s*['"`]/);
    assert.doesNotMatch(source, /\bexecSync\b|\bexec\(/);
  });
});

describe('the check program over a made-up server folder', { skip: NOT_LINUX }, () => {
  const HAS_PERL = existsSync('/usr/bin/perl') && spawnSync('/usr/bin/perl', ['-MEncode', '-MDigest::MD5', '-e', '1'], { stdio: 'ignore' }).status === 0;
  let root;
  let report;
  let result;
  let withoutPerl;

  const program = (tool, name, body) => {
    const file = path.join(root, 'aim', 'tools', `linux-${process.arch}`, tool, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  };

  before(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'aim-anywhere-real-'));
    const app = path.join(root, 'aim');
    const dist = path.join(app, 'worker', 'dist');
    mkdirSync(dist, { recursive: true });
    const built = await buildCheckProgram({ root: ROOT, outDir: dist });
    symlinkSync(path.join(ROOT, 'apps', 'worker', 'node_modules'), path.join(app, 'worker', 'node_modules'));
    const argonLink = path.join(app, 'web', 'apps', 'web', '.next', 'node_modules', '@node-rs', 'argon2-abc123');
    mkdirSync(path.dirname(argonLink), { recursive: true });
    symlinkSync(realpathSync(path.join(ROOT, 'apps', 'web', 'node_modules', '@node-rs', 'argon2')), argonLink);
    program('ffmpeg', 'ffmpeg', 'echo "ffmpeg version 9"');
    program('hugin', 'nona', `echo "nona: ${LOADER_ERROR}: libfoo.so.1: cannot open shared object file" >&2; exit 127`);
    if (HAS_PERL) {
      mkdirSync(path.join(app, 'tools', `linux-${process.arch}`, 'perl', 'bin'), { recursive: true });
      symlinkSync('/usr/bin/perl', path.join(app, 'tools', `linux-${process.arch}`, 'perl', 'bin', 'perl'));
    }
    writeFileSync(path.join(app, 'tools', `linux-${process.arch}`, 'shipped-programs.txt'), 'ffmpeg\nnona\nls\nperl\n');
    const { TINY_JPEG } = await import(new URL('../test/helpers/media.ts', import.meta.url).href);
    const probes = [
      { name: 'ffmpeg', cmd: 'ffmpeg', args: ['-version'] },
      { name: 'nona', cmd: 'nona', args: ['-h'] },
      { name: 'ls', cmd: 'ls', args: ['--version'] },
      { name: 'perl', cmd: 'perl', args: ['-e', 'print "perl\\n"'] },
      { name: 'unlisted', cmd: 'cat', args: ['--version'] },
    ];
    const spec = encodeSpec(specOf({ probes, jpeg: TINY_JPEG }));
    const run = () => spawnSync(process.execPath, [built.file, spec], { cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: root }, timeout: 120_000 });
    result = run();
    report = JSON.parse(result.stdout.trim().split('\n').at(-1));
    // The app's own Perl taken away, with the machine's still on PATH: the run must say the app has none, and never start the machine's.
    rmSync(path.join(app, 'tools', `linux-${process.arch}`, 'perl'), { recursive: true, force: true });
    withoutPerl = JSON.parse(run().stdout.trim().split('\n').at(-1));
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it('prints one JSON document with Node\'s version, the three native modules answering and the programs of the list, and nothing else on stdout', () => {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim().split('\n').length, 1);
    assert.equal(report.node, process.version);
    assert.deepEqual(report.modules.map((m) => [m.name, m.status]), [['better-sqlite3', 'ok'], ['sharp', 'ok'], ['@node-rs/argon2', 'ok']]);
    assert.equal(report.modules[0].answer, 1);
    assert.deepEqual(report.shipped, ['ffmpeg', 'ls', 'nona', 'perl']);
  });

  it('finds each listed program through the worker\'s resolver in the bundled folder beside the worker, runs it by that path and hands back what it printed', () => {
    const ffmpeg = report.programs.find((p) => p.name === 'ffmpeg');
    assert.equal(ffmpeg.state, 'answered');
    assert.equal(ffmpeg.via, 'bundled');
    assert.ok(ffmpeg.path.startsWith(path.join(realpathSync(root), 'aim', 'tools')) || ffmpeg.path.startsWith(path.join(root, 'aim', 'tools')), ffmpeg.path);
    assert.equal(ffmpeg.status, 0);
    assert.match(ffmpeg.out, /ffmpeg version 9/);
    const nona = report.programs.find((p) => p.name === 'nona');
    assert.equal(nona.status, 127);
    assert.ok(nona.out.includes(LOADER_ERROR));
  });

  it('never looks a listed program up on PATH, and asks only for the listed ones', () => {
    const ls = report.programs.find((p) => p.name === 'ls');
    assert.equal(ls.state, 'missing', '/bin/ls is on PATH and listed as shipped, so it is missing');
    assert.equal(report.programs.some((p) => p.name === 'unlisted'), false);
  });

  it('judges the real document: the loader\'s error and the missing program are found, the program that answers passes', () => {
    const probes = [
      { name: 'ffmpeg', cmd: 'ffmpeg', args: [], expect: (out) => out.includes('ffmpeg version 9') },
      { name: 'nona', cmd: 'nona', args: [] },
      { name: 'ls', cmd: 'ls', args: [] },
      { name: 'perl', cmd: 'perl', args: [] },
    ];
    const problems = judgeImage(result, { probes, expectedNode: process.version.slice(1), expectedShipped: ['ffmpeg', 'ls', 'nona', 'perl'] }).problems.filter((p) => !p.startsWith('exiftool:'));
    assert.ok(problems.some((p) => p.startsWith('nona: ') && p.includes(LOADER_ERROR)), problems.join('\n'));
    assert.ok(problems.some((p) => p.startsWith('ls: ') && p.includes('not found')), problems.join('\n'));
    assert.ok(!problems.some((p) => p.startsWith('ffmpeg: ')), problems.join('\n'));
  });

  it('says the app has no Perl of its own when the folder lacks one, although the machine has one on PATH and the list says perl ships: that Perl is never started', () => {
    assert.equal(withoutPerl.exiftool.state, 'fails');
    assert.match(withoutPerl.exiftool.error, /the app's own Perl is missing.*A Perl of the system is never used/);
    assert.equal(withoutPerl.programs.find((p) => p.name === 'perl').state, 'missing');
  });

  it('writes a capture date into a JPEG and reads it back through ExifTool on the shipped Perl, and every ExifTool process is that Perl\'s file', { skip: !HAS_PERL && 'needs a full Perl (Encode and Digest::MD5) to stand in for the shipped one' }, () => {
    assert.equal(report.exiftool.state, 'read', JSON.stringify(report.exiftool));
    assert.equal(report.exiftool.readBack, EXIF_DATE);
    assert.equal(report.exiftool.perlReal, realpathSync('/usr/bin/perl'));
    assert.ok(report.exiftool.processes.length > 0);
    for (const process_ of report.exiftool.processes) assert.equal(process_.exe, realpathSync('/usr/bin/perl'));
  });
});

describe('the script as a whole', () => {
  it('has a usage line that names every option, the flag that pulls included: run with no arguments it says what is missing, prints the line on stderr and exits 2', () => {
    const ran = spawnSync(process.execPath, [path.join(import.meta.dirname, 'appimage-anywhere.mjs')], { encoding: 'utf8', timeout: 60_000 });
    assert.equal(ran.status, 2, ran.stderr);
    assert.equal(ran.stdout, '');
    assert.equal(ran.stderr, 'appimage-anywhere: --appimage is required\nusage: appimage-anywhere.mjs --appimage <file> --arch x64|arm64 [--pull]\n');
  });

  it('mounts nothing of the host: no bind mount and no -v, so it works where the Docker daemon is not on this machine\'s file system', () => {
    const source = readFileSync(path.join(import.meta.dirname, 'appimage-anywhere.mjs'), 'utf8').split('\n').filter((line) => !line.trimStart().startsWith('//') && !line.trimStart().startsWith('*') && !line.trimStart().startsWith('/**')).join('\n');
    assert.ok(!source.includes('type=bind'));
    assert.ok(!/'-v'|'--volume'/.test(source));
  });
});
