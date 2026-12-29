// What a built image must carry for its licences, and the one check of it (scripts/smoke.mjs runs it in a container of the image, beside its tool checks): AIM's own
// licence and the notices in /app, the licence text of each program the Dockerfile downloads (rclone, restic, dnglab), three of the common licence texts the slim base image
// keeps (the GPL and LGPL ones the programs from Debian point to), and the copyright file of the Debian package that owns each program the image installs. A Debian package's
// copyright file is /usr/share/doc/<package>/copyright; the package of a program is the one `dpkg -S <program>` names in a built image (ffmpeg and ffprobe: ffmpeg; Hugin's tools:
// hugin-tools; perl: perl-base; the exFAT tools: exfatprogs). scripts/dockerfile.test.mjs pins the Dockerfile's side of the first five; the image build proves the rest.

/** The packages of the programs the image installs from Debian, each with a copyright file of its own in a folder of its own (a folder that is a link has none). */
export const DEBIAN_PACKAGES = ['ffmpeg', 'hugin-tools', 'enfuse', 'enblend', 'gphoto2', 'perl-base', 'exfatprogs', 'tini'];

/** Every file the image must hold, in the order the smoke lists them. */
export const IMAGE_LICENCE_FILES = [
  '/app/LICENSE',
  '/app/THIRD-PARTY-NOTICES.md',
  '/usr/share/doc/rclone/COPYING',
  '/usr/share/doc/restic/LICENSE',
  '/usr/share/doc/dnglab/LICENSE',
  '/usr/share/common-licenses/GPL-2',
  '/usr/share/common-licenses/GPL-3',
  '/usr/share/common-licenses/LGPL-2.1',
  ...DEBIAN_PACKAGES.map((name) => `/usr/share/doc/${name}/copyright`),
];

/** The command to run in the image (`docker run --entrypoint ls <image> -1 -d ...` takes the list after the program): `ls` prints each file it finds and says `cannot access` for each it does not. */
export const licenceListCommand = () => ['ls', '-1', '-d', ...IMAGE_LICENCE_FILES];

const plural = (count) => (count === 1 ? 'licence file' : 'licence files');
const firstLine = (text) => String(text).split(/\r?\n/).find((line) => line.trim() !== '') ?? '';

/** The words for the files the listing lacks (a file is found only when a whole line is its path), or undefined when it holds every one. */
export function imageLicenceProblem({ image, stdout }) {
  const listed = new Set(typeof stdout === 'string' ? stdout.split(/\r?\n/).map((line) => line.trim()) : []);
  const missing = IMAGE_LICENCE_FILES.filter((file) => !listed.has(file));
  return missing.length === 0 ? undefined : `the image ${image} lacks ${missing.length} ${plural(missing.length)}: ${missing.join(', ')}`;
}

/**
 * Asks the image to list its licence files. `run(command)` runs the command in a container of the image (`command` is the whole `licenceListCommand` list, program first) and
 * returns its stdout, throwing when it exits non-zero (the error carries `stdout` and `stderr`, as a child process's does; it may be asynchronous). Resolves with the problem, or
 * undefined when every file is there. Never throws: a container that could not run `ls` at all is told as that and names no file.
 */
export async function proveImageLicences({ run, image }) {
  try {
    return imageLicenceProblem({ image, stdout: await run(licenceListCommand()) });
  } catch (error) {
    const stdout = String(error?.stdout ?? '');
    const stderr = String(error?.stderr ?? '');
    // `ls` exits 2 for a missing file and still prints the rest; a container that never ran it printed nothing and gave no `cannot access`.
    if (stdout.trim() !== '' || stderr.includes('cannot access')) {
      const problem = imageLicenceProblem({ image, stdout });
      if (problem !== undefined) return problem;
    }
    return `could not list the licence files in the image ${image}: ${firstLine(stderr) || firstLine(error?.message)}`.slice(0, 400);
  }
}
