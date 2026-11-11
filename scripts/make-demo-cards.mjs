#!/usr/bin/env node
// Builds the demo's media cards under test/fixtures/demo-cards/ (gitignored; Task 179, SH-10). The cards are made by the transform lane's
// generators (test/fixtures/demo-cards.ts) and those need ffmpeg, heif-enc and exiftool, so by default the work happens in the
// real-tool lane's container (scripts/lane-image.mjs: cached, the tools install once) and only Docker is needed on the host, whatever
// its OS. The working tree goes in on stdin as a tar (scripts/working-tree.mjs, the tree the next commit would hold), the cards come
// back on stdout as a tar and are unpacked here with their mtimes: a file's mtime is part of the dedupe key and dates a card's
// files. A card is rebuilt only when the generator files changed (a hash in test/fixtures/demo-cards/.demo-spec/<name>).
//
//   node scripts/make-demo-cards.mjs [--force] [--here --out <dir>] [name...]
//
// --here builds in this process into <dir> (what the container runs; also usable on a machine that has the tools).
import console from 'node:console';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { ensureLaneImage } from './lane-image.mjs';
import { runner } from './run.mjs';
import { workingTree } from './working-tree.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const CARDS_DIR = path.join(ROOT, 'test', 'fixtures', 'demo-cards');
const SPEC_DIR = path.join(CARDS_DIR, '.demo-spec');
const NAMES = ['holiday', 'brackets'];

/** `{ force, here, out, names }` from the command line; throws on anything it does not know. */
export function parseArgs(argv) {
  const opts = { force: false, here: false, out: undefined, names: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--force') opts.force = true;
    else if (arg === '--here') opts.here = true;
    else if (arg === '--out') opts.out = argv[++i];
    else if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}`);
    else opts.names.push(arg);
  }
  const unknown = opts.names.filter((n) => !NAMES.includes(n));
  if (unknown.length > 0) throw new Error(`Unknown demo card(s): ${unknown.join(', ')}; known: ${NAMES.join(', ')}`);
  if (opts.here && opts.out === undefined) throw new Error('--here needs --out <dir>');
  return opts;
}

/** The cards whose stamp is missing or differs from `hash`, or all of `names` with `force`. */
export function staleCards(names, stamps, hash, force) {
  return names.filter((name) => force || stamps.get(name) !== hash);
}

async function stampsOf(names) {
  const entries = await Promise.all(names.map(async (name) => [name, await readFile(path.join(SPEC_DIR, name), 'utf8').then((t) => t.trim(), () => undefined)]));
  return new Map(entries);
}

/** Runs the lane container on the working tree and unpacks the cards it prints as a tar into `dest`. */
async function buildInContainer(names, dest) {
  const { run, runSync, start } = runner(ROOT, process.env);
  const tree = workingTree(runSync, ROOT);
  const tag = await ensureLaneImage({ runner: { run, runSync }, tree });
  const container = `aim-demo-cards-${randomBytes(4).toString('hex')}`;
  const script = ['set -eu', 'cd /w && tar -xf -', `node scripts/make-demo-cards.mjs --here --out /tmp/demo-out ${names.join(' ')} >&2`, 'tar -cf - -C /tmp/demo-out .'].join('\n');
  await mkdir(dest, { recursive: true });
  const archive = start('git', ['archive', '--format=tar', tree], { stdio: ['ignore', 'pipe', 'inherit'] });
  const docker = start('docker', ['run', '--rm', '-i', '--name', container, '--user', 'node', tag, 'sh', '-c', script], { stdio: ['pipe', 'pipe', 'inherit'] });
  // In the destination itself: GNU tar reads a drive letter in -C as a remote host.
  const unpack = runner(dest, process.env).start('tar', ['-xf', '-'], { stdio: ['pipe', 'inherit', 'inherit'] });
  docker.stdin.on('error', () => undefined);
  archive.stdout.pipe(docker.stdin);
  docker.stdout.pipe(unpack.stdin);
  const ended = (child) => new Promise((resolve) => child.on('close', (code) => resolve(code ?? 1)));
  const stop = () => {
    runSync('docker', ['rm', '-f', container], { stdio: 'ignore' });
    process.exit(130);
  };
  process.on('SIGINT', stop);
  const [archived, built, unpacked] = await Promise.all([ended(archive), ended(docker), ended(unpack)]);
  process.off('SIGINT', stop);
  if (archived !== 0 || built !== 0 || unpacked !== 0) throw new Error(`building the demo cards failed (git archive ${archived}, docker ${built}, tar ${unpacked})`);
}

async function main(argv) {
  const opts = parseArgs(argv);
  const names = opts.names.length > 0 ? opts.names : NAMES;
  const { buildDemoCards, generatorHash } = await import(pathToFileURL(path.join(ROOT, 'test', 'fixtures', 'demo-cards.ts')).href);
  if (opts.here) {
    const { endExiftool } = await import(pathToFileURL(path.join(ROOT, 'apps', 'worker', 'src', 'dates.ts')).href);
    try {
      await buildDemoCards(path.resolve(opts.out), names);
    } finally {
      await endExiftool();
    }
    return;
  }
  const hash = await generatorHash();
  const stale = staleCards(names, await stampsOf(names), hash, opts.force);
  if (stale.length === 0) {
    console.log('Nothing to build: every demo card is up to date.');
    return;
  }
  console.log(`Building ${stale.join(', ')} in the lane container (the first run downloads the tools).`);
  await Promise.all(stale.map((name) => rm(path.join(CARDS_DIR, name), { recursive: true, force: true })));
  await buildInContainer(stale, CARDS_DIR);
  await mkdir(SPEC_DIR, { recursive: true });
  await Promise.all(stale.map((name) => writeFile(path.join(SPEC_DIR, name), `${hash}\n`)));
  console.log(`Built: ${stale.join(', ')}`);
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  }
}
