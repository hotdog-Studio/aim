// Stand-ins for the system's tar, dpkg-deb and bzip2 in the tests of scripts/tools-unpack.mjs and of `tools:fetch` for Linux (Task 230a), so that the whole
// fetch (the manifest, the verified bytes, the unpack, the marker, "in place") runs on every machine. The "archives" are JSON texts that name what the fake
// tool writes; the real tools, on real archives, are tried in scripts/tools-unpack-real.test.mjs on Linux. A fake takes the same arguments the product
// passes (it reads the archive after `-f`, the folder after `-C`, the member names after `--`), so a wrong argument list fails here too.
import { Buffer } from 'node:buffer';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** A tar's bytes: `members` is `{ '<name>': { data?, mode?, link?, dir? } }`. */
export const fakeTar = (members) => Buffer.from(JSON.stringify({ members }));
/** A .deb's bytes: `files` is `{ '<path>': 'text' | { data, mode } }`, `links` is `{ '<path>': '<target>' }`. */
export const fakeDeb = (files, links = {}) => Buffer.from(JSON.stringify({ files, links }));
/** A bzip2 file's bytes: the text the fake bzip2 unpacks to. */
export const fakeBz2 = (text) => Buffer.from(`BZ2:${text}`);

function put(dest, spec) {
  mkdirSync(path.dirname(dest), { recursive: true });
  if (spec.link !== undefined) symlinkSync(spec.link, dest);
  else if (spec.dir === true) mkdirSync(dest, { recursive: true });
  else writeFileSync(dest, spec.data ?? '', { mode: spec.mode ?? 0o644 });
}

const specOf = (value) => (typeof value === 'string' ? { data: value } : value);
const valueAfter = (args, flag) => args[args.indexOf(flag) + 1];

function fakeTarRun(args) {
  const archive = JSON.parse(readFileSync(valueAfter(args, '-f'), 'utf8'));
  const dest = valueAfter(args, '-C');
  for (const name of args.slice(args.indexOf('--') + 1)) {
    const spec = archive.members[name];
    if (spec === undefined) return { status: 2, stdout: '', stderr: `tar: ${name}: Not found in archive\ntar: Exiting with failure status due to previous errors\n` };
    put(path.join(dest, ...name.split('/')), spec);
  }
  return { status: 0, stdout: '', stderr: '' };
}

function fakeDebRun(args) {
  const deb = JSON.parse(readFileSync(args[1], 'utf8'));
  const dest = args[2];
  mkdirSync(dest, { recursive: true });
  for (const [file, value] of Object.entries(deb.files)) put(path.join(dest, ...file.split('/')), specOf(value));
  for (const [file, target] of Object.entries(deb.links ?? {})) put(path.join(dest, ...file.split('/')), { link: target });
  return { status: 0, stdout: '', stderr: '' };
}

function fakeBzipRun(args) {
  const copy = args.at(-1);
  const bytes = readFileSync(copy);
  if (!bytes.toString('latin1').startsWith('BZ2:')) return { status: 2, stdout: '', stderr: `bzip2: ${copy} is not a bzip2 file.\n` };
  writeFileSync(copy.slice(0, -'.bz2'.length), bytes.subarray(4), { flag: 'wx' });
  return { status: 0, stdout: '', stderr: '' };
}

const FAKES = { tar: fakeTarRun, 'dpkg-deb': fakeDebRun, bzip2: fakeBzipRun };

/** The system tools of a Linux host, as the fetch resolves them: names to absolute paths (none of them exist: the fakes answer for them). */
export const SYSTEM_TOOLS = { tar: '/usr/bin/tar', gzip: '/usr/bin/gzip', xz: '/usr/bin/xz', bzip2: '/usr/bin/bzip2', 'dpkg-deb': '/usr/bin/dpkg-deb' };

/**
 * The `run(file, args, { timeout, env })` of the fetch's deps, answering for the three programs above. `calls` records `{ file, args, options }`; `fail` makes one
 * program (by name) answer `{ status, stderr }` instead of running; `before(name, args)` runs first (a test changes a file there).
 */
export function fakeUnpackRun({ fail = {}, before } = {}) {
  const calls = [];
  const run = (file, args, options = {}) => {
    calls.push({ file, args, options });
    const name = path.posix.basename(file);
    before?.(name, args);
    if (fail[name] !== undefined) return Promise.resolve({ stdout: '', stderr: '', ...fail[name] });
    const fake = FAKES[name];
    return Promise.resolve(fake === undefined ? { status: null, error: new Error(`${file} is not a fake program`), stdout: '', stderr: '' } : fake(args));
  };
  return { run, calls };
}
