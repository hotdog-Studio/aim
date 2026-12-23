// The real-tool lane's tools: the one place that says how every external binary the
// worker's real-tool suites run against gets installed (`TOOL_STEPS`) and how to ask each one whether it answers (`probesFor`).
//
// - scripts/preflight-linux.mjs runs TOOL_STEPS in a fresh container, as it always did.
// - scripts/lane-image.mjs bakes the same steps into the cached lane image (`aim-lane-test:<hash>`), which scripts/preflight-lane.mjs
//   (Jenkins' "Run Real-Tool Tests" stage) runs the suites in.
// - scripts/assert-lane-tools.mjs asks every probe before the suites start, so a tool that is missing is a red build and never a
//   skipped suite: the suites skip themselves when a binary is absent (`describe.skipIf(!HAS_X)`), which is right on a developer's
//   machine and wrong on CI.
//
// scripts/preflight-lane-native.mjs runs the same probes on a Windows host, through the worker's resolver; WINDOWS_TOOL_GROUPS below
// says which docs/deploy.md row installs each tool there (a tool asked of Linux only, `heif-enc`, has none).
//
// The steps run in /w, whose Dockerfile (the repo's) holds the pins they read with sed: RCLONE_VERSION, DNGLAB_VERSION and its
// SHA-256s, RESTIC_VERSION and its SHA-256s, IMMICH_CLI_VERSION. scripts/ascmhl-requirements.txt holds the ASC MHL pin.
import { ascmhlVersion, dockerfilePin } from './pin-readers.mjs';
import { baseId, parseLockfile } from './third-party.mjs';

// The two readers of the pins (`ascmhlVersion`, `dockerfilePin`) live in scripts/pin-readers.mjs and are exported from here as they always were.
export { ascmhlVersion, dockerfilePin };

/** The bounds of apt's connections (three retries, a 30 second stall time-out for http and https), as the desktop layer of the lane image has them: a stalled mirror ends the step instead of hanging the gate. */
export const APT_BOUNDS = '-o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30';

/**
 * The shell steps that install every tool, in order, to be joined with ` && ` (the caller starts with `set -eu` and a cwd holding
 * the Dockerfile). Each step that checks a version fails the run when the tool is missing or is not the pinned release.
 *
 * perl: exiftool-vendored runs the Perl exiftool on Linux and slim ships perl-base only.
 * rclone: official download, the release the Dockerfile's `ARG RCLONE_VERSION=` pins.
 * python3 + a venv at /opt/ascmhl: the ASC MHL writer's tests run the reference tool's `ascmhl-debug verify` (the PyPI package has no
 * `ascmhl verify`; the command is on its debug entry point). Debian's python3 is externally managed, so the package goes into a venv and
 * its entry points are linked into PATH; it installs from the hashed requirements file (`--require-hashes`), then the version is checked.
 * ffmpeg, hugin-tools, enfuse, enblend: Debian bookworm's, the image's own. libheif-examples: only for `heif-enc`, which makes the
 * lane's HEICs (the only 10-bit file there is); the product image no longer installs it, since the HEIC transform decodes with the built-in
 * decoder on every platform, so there is no `heif-convert` to ask for.
 * dnglab and restic: the releases the image ships, the .deb / .bz2 checked against the Dockerfile's SHA-256 before use.
 * @immich/cli: the release the Dockerfile's `ARG IMMICH_CLI_VERSION=` pins: the immich-cli exporter's lane runs the real CLI
 * against a fake Immich server.
 * make g++ (python3 is above): the toolchain node-gyp falls back to when better-sqlite3's prebuilt download fails.
 * bzip2 and xz-utils: what `corepack pnpm tools:fetch` unpacks the Linux kinds with: the system's tar starts xz for a tar.xz, bzip2 unpacks restic's .bz2; tar, gzip and
 * dpkg-deb are Debian's base. The Debian slim images have neither, so a Linux gate that runs the fetch needs them in the image.
 */
export function toolSteps(ascmhlPin) {
  return [
    `apt-get ${APT_BOUNDS} update -qq >/dev/null`,
    `DEBIAN_FRONTEND=noninteractive apt-get ${APT_BOUNDS} install -y -qq --no-install-recommends perl ca-certificates curl unzip git python3 python3-venv ffmpeg libheif-examples hugin-tools enfuse enblend bzip2 xz-utils make g++ >/dev/null`,
    'RCLONE_VERSION=$(sed -n "s/^ARG RCLONE_VERSION=//p" Dockerfile)',
    'test -n "$RCLONE_VERSION"',
    'curl -fsSL -o /tmp/rclone.zip "https://downloads.rclone.org/v$RCLONE_VERSION/rclone-v$RCLONE_VERSION-linux-$(dpkg --print-architecture).zip"',
    'unzip -q -j -o /tmp/rclone.zip "*/rclone" -d /usr/local/bin',
    'chmod 755 /usr/local/bin/rclone',
    'rclone version | head -n 1',
    // dnglab, by the Dockerfile's pin (the same download the image's `dnglab` stage makes). A version or hash that is not there fails the lane.
    'DNGLAB_VERSION=$(sed -n "s/^ARG DNGLAB_VERSION=//p" Dockerfile)',
    'DNGLAB_ARCH=$(dpkg --print-architecture)',
    'DNGLAB_SHA256=$(sed -n "s/^ARG DNGLAB_SHA256_$(echo $DNGLAB_ARCH | tr a-z A-Z)=//p" Dockerfile)',
    'test -n "$DNGLAB_VERSION" && test -n "$DNGLAB_SHA256"',
    'curl -fsSL -o /tmp/dnglab.deb "https://github.com/dnglab/dnglab/releases/download/v$DNGLAB_VERSION/dnglab_$DNGLAB_VERSION-1_$DNGLAB_ARCH.deb"',
    'echo "$DNGLAB_SHA256  /tmp/dnglab.deb" | sha256sum -c -',
    'dpkg-deb -x /tmp/dnglab.deb /tmp/dnglab',
    'install -m 755 /tmp/dnglab/usr/bin/dnglab /usr/local/bin/dnglab',
    // The DNG lane skips without dnglab: fail the lane loudly instead, on the pinned version.
    'dnglab --version | grep -qx "dnglab $DNGLAB_VERSION"',
    // restic, by the Dockerfile's pin (the same release the image copies from restic/restic). A version or hash that is not there fails the lane.
    'RESTIC_VERSION=$(sed -n "s/^ARG RESTIC_VERSION=//p" Dockerfile)',
    'RESTIC_ARCH=$(dpkg --print-architecture)',
    'RESTIC_SHA256=$(sed -n "s/^ARG RESTIC_SHA256_$(echo $RESTIC_ARCH | tr a-z A-Z)=//p" Dockerfile)',
    'test -n "$RESTIC_VERSION" && test -n "$RESTIC_SHA256"',
    'curl -fsSL -o /tmp/restic.bz2 "https://github.com/restic/restic/releases/download/v$RESTIC_VERSION/restic_${RESTIC_VERSION}_linux_$RESTIC_ARCH.bz2"',
    'echo "$RESTIC_SHA256  /tmp/restic.bz2" | sha256sum -c -',
    'bzip2 -dc /tmp/restic.bz2 > /usr/local/bin/restic',
    'chmod 755 /usr/local/bin/restic',
    // The restic lane skips without restic: fail the lane loudly instead, on the pinned version.
    'restic version | grep -q "^restic $RESTIC_VERSION "',
    // The video lane skips without ffmpeg: fail the lane loudly instead.
    'ffmpeg -version | head -n 1',
    'ffprobe -version >/dev/null',
    // The HEIC lane skips without heif-enc (it makes the lane's HEICs): fail the lane loudly instead. libheif 1.15's tools have no
    // --version (they print their usage and exit 0), so ask what the lane relies on: an HEVC encoder.
    'dpkg-query -W libheif-examples',
    'heif-enc --list-encoders | grep -q x265',
    // The HDR lane skips without align_image_stack and enfuse: fail the lane loudly instead. align_image_stack has no --version
    // (it prints its usage with -h and exits 0), so ask for that and for its name; enfuse prints "enfuse x.y".
    'align_image_stack -h | grep -q "align_image_stack: align overlapping images"',
    'enfuse --version | head -n 1 | grep -q "^enfuse "',
    // The panorama lane skips without Hugin's chain and enblend: fail the lane loudly instead. hugin_executor exits 255 for its help
    // (it wants a project), so only its presence is asked; the others print their usage with -h and exit 0.
    'command -v hugin_executor',
    'pto_gen -h | grep -q "pto_gen: generate project file from images"',
    'cpfind --version | head -n 1 | grep -q "^Hugin.s cpfind "',
    'cpclean -h | grep -q "cpclean: remove wrong control points"',
    'autooptimiser -h | grep -q "autooptimiser: optimize image positions"',
    'pano_modify -h | grep -q "pano_modify: change output parameters"',
    'enblend --version | head -n 1 | grep -q "^enblend "',
    'python3 -m venv /opt/ascmhl',
    '/opt/ascmhl/bin/pip install -q --disable-pip-version-check --require-hashes -r scripts/ascmhl-requirements.txt',
    `/opt/ascmhl/bin/pip show ascmhl | grep -qx 'Version: ${ascmhlPin}'`,
    'ln -s /opt/ascmhl/bin/ascmhl /opt/ascmhl/bin/ascmhl-debug /usr/local/bin/',
    'ascmhl --version',
    // The writer's reference cases skip without `ascmhl-debug`: fail the lane loudly instead of skipping them.
    'ascmhl-debug verify --help >/dev/null',
    // The immich-cli lane skips without `immich`: fail the lane loudly instead, on the pinned version (npm's global bin is on PATH).
    'IMMICH_CLI_VERSION=$(sed -n "s/^ARG IMMICH_CLI_VERSION=//p" Dockerfile)',
    'test -n "$IMMICH_CLI_VERSION"',
    'npm install -g "@immich/cli@$IMMICH_CLI_VERSION" >/dev/null 2>&1 && npm cache clean --force >/dev/null 2>&1',
    'immich --version | grep -qx "$IMMICH_CLI_VERSION"',
  ];
}

/**
 * What each tool must answer, for scripts/assert-lane-tools.mjs: `{ name, cmd, args, expect }`, `expect` a function over the
 * command's stdout and stderr together (or undefined: the command only has to start and exit 0 or 255). `pins` holds the Dockerfile's
 * `rclone`, `restic`, `dnglab` and `immich` versions and the `ascmhl` pin; an unset pin makes that tool's probe fail, saying so.
 * `platform` (default `linux`, the lane image) matters for one thing: Hugin's own programs print a usage banner that starts with their name,
 * and the Windows builds print it WITH `.exe` (`pto_gen.exe: generate project file from images`), so on `win32` the banner is accepted with
 * or without `.exe`; the program's name and its description are still both required, so another program's answer is still refused.
 */
export function probesFor(pins, platform = 'linux') {
  const has = (text) => (out) => out.includes(text);
  // `<program>: <description>`: on win32 also `<program>.exe: <description>`. Nothing else about the rule changes on any platform.
  const banner = (program, description) => (out) =>
    out.includes(`${program}: ${description}`) || (platform === 'win32' && out.includes(`${program}.exe: ${description}`));
  // A version is the pin and not a longer one (1.75.2 is not 1.75.20 or 1.75.2.1): what follows it is not part of a version number.
  const versionEnds = (out, at) => at >= out.length || !/[\w.]/.test(out[at]);
  const pinned = (pin, prefix) => (out) => pin !== undefined && out.startsWith(`${prefix}${pin}`) && versionEnds(out, prefix.length + pin.length);
  const mentions = (pin) => (out) => {
    for (let at = out.indexOf(pin); at !== -1; at = out.indexOf(pin, at + 1)) {
      if ((at === 0 || !/[\w.]/.test(out[at - 1])) && versionEnds(out, at + pin.length)) return true;
    }
    return false;
  };
  const tool = (name, cmd, args, expect) => ({ name, cmd, args, expect });
  return [
    tool('rclone', 'rclone', ['version'], pinned(pins.rclone, 'rclone v')),
    tool('restic', 'restic', ['version'], pinned(pins.restic, 'restic ')),
    tool('dnglab', 'dnglab', ['--version'], pinned(pins.dnglab, 'dnglab ')),
    tool('immich', 'immich', ['--version'], (out) => pins.immich !== undefined && out.trim() === pins.immich),
    tool('ffmpeg', 'ffmpeg', ['-version'], has('ffmpeg version')),
    tool('ffprobe', 'ffprobe', ['-version'], has('ffprobe version')),
    tool('heif-enc', 'heif-enc', ['--list-encoders'], has('x265')),
    tool('align_image_stack', 'align_image_stack', ['-h'], banner('align_image_stack', 'align overlapping images')),
    tool('enfuse', 'enfuse', ['--version'], has('enfuse ')),
    tool('enblend', 'enblend', ['--version'], has('enblend ')),
    tool('pto_gen', 'pto_gen', ['-h'], banner('pto_gen', 'generate project file from images')),
    tool('cpfind', 'cpfind', ['--version'], has('cpfind ')),
    tool('cpclean', 'cpclean', ['-h'], banner('cpclean', 'remove wrong control points')),
    tool('autooptimiser', 'autooptimiser', ['-h'], banner('autooptimiser', 'optimize image positions')),
    tool('pano_modify', 'pano_modify', ['-h'], banner('pano_modify', 'change output parameters')),
    // hugin_executor exits 255 for its help (it wants a project): only that it starts is asked.
    tool('hugin_executor', 'hugin_executor', ['--help'], undefined),
    tool('ascmhl', 'ascmhl', ['--version'], (out) => pins.ascmhl !== undefined && mentions(pins.ascmhl)(out)),
    tool('ascmhl-debug', 'ascmhl-debug', ['verify', '--help'], undefined),
  ];
}

/**
 * The tools AIM does not ask a machine that is not Linux for: `heif-enc` only makes the lane's HEICs (the only 10-bit file there is), libheif
 * has no Windows build, and the lane's HEICs on such a machine are the committed files the Windows HEIF encoder wrote. The HEIC/HEIF
 * transform itself needs no program on any platform (apps/worker/src/transforms/heif-decode.ts).
 */
export const LINUX_ONLY_PROBES = new Set(['heif-enc']);

/** The probes for a machine of `platform` (`process.platform` of the script that asks): all of them on Linux, without the Linux-only ones elsewhere. */
export function probesForHost(pins, platform) {
  const probes = probesFor(pins, platform);
  return platform === 'linux' ? probes : probes.filter((probe) => !LINUX_ONLY_PROBES.has(probe.name));
}

/**
 * The probes asked of a bundled folder of fetched tools and of nothing else: the Linux app ships gphoto2 and the Perl that runs ExifTool, but the lane image installs neither of its own
 * kind (its tools are the distribution's packages and the lane's installs; its own Perl is Debian's and is not the app's) and Windows has no build of either, so no host's check on its PATH can
 * ask for them. A program may be bundle-only when every need of the worker that names it is Linux-only (`windows: false`) and only the Linux keys of the manifest fetch it (`scripts/lane-tools.test.mjs` checks the rule for each).
 * gphoto2 exits 0 even when its drivers are not found, so the exit code proves nothing: one call lists the ports and the cameras, and the answer must name a port of each kind the
 * port drivers serve (`ptpip:`, `usb:`) and the camera class every PTP camera falls back on. With a wrong `IOLIBS` it says "Devices found: -2" and lists no port; with a wrong
 * `CAMLIBS` it says "Number of supported cameras: 0" and lists no camera. The three strings therefore prove that both variables of the set's run settings reach the program.
 * perl loads two compiled modules (Encode and Digest::MD5, both in libperl5.34's folder, which `PERL5LIB` and the library path must reach) and prints its version, which must be the packages'
 * 5.34.0: a wrong `PERL5LIB` or library path makes the load fail with no version, and the lane image's own Perl answers 5.36, so a Perl of the machine cannot pass for the app's own.
 */
const BUNDLE_ONLY = [
  { name: 'gphoto2', cmd: 'gphoto2', args: ['--list-ports', '--list-cameras'], expect: (out) => ['ptpip:', 'usb:', '"USB PTP Class Camera"'].every((text) => out.includes(text)) },
  { name: 'perl', cmd: 'perl', args: ['-MEncode', '-MDigest::MD5', '-e', String.raw`print "perl $^V\n"`], expect: (out) => out.includes('perl v5.34.0') },
];

/** The names of the bundle-only probes. */
export const BUNDLE_ONLY_PROBES = new Set(BUNDLE_ONLY.map((probe) => probe.name));

/** The probes for the bundled folder of `platform`: those of a host, and on Linux the bundle-only ones after them. */
export function probesForBundle(pins, platform) {
  const probes = probesForHost(pins, platform);
  return platform === 'linux' ? [...probes, ...BUNDLE_ONLY] : probes;
}

/**
 * The Windows install groups: the tools that come from one install, in the order `tools:fetch` fetches them (they were the owner's installs before). `label` is
 * the first cell of the group's row in docs/deploy.md's "Tools on Windows" table; `names` are the tool names the row covers (the lane's
 * probes and the names of TOOL_NEEDS). scripts/preflight-lane-native.mjs sends the reader to that row for every tool it did not find, and
 * scripts/lane-tools.test.mjs fails when a probe or a tool of TOOL_NEEDS is in no group or a group has no row.
 */
export const WINDOWS_TOOL_GROUPS = [
  { label: 'ffmpeg, ffprobe', names: ['ffmpeg', 'ffprobe'] },
  { label: 'rclone', names: ['rclone'] },
  { label: 'restic', names: ['restic'] },
  { label: 'dnglab', names: ['dnglab'] },
  { label: 'Hugin', names: ['align_image_stack', 'enfuse', 'enblend', 'pto_gen', 'cpfind', 'cpclean', 'autooptimiser', 'pano_modify', 'hugin_executor'] },
  { label: 'ascmhl', names: ['ascmhl', 'ascmhl-debug'] },
  { label: 'Immich CLI', names: ['immich'] },
];

/** The group `name` is installed with, or undefined. */
export const groupOfTool = (name) => WINDOWS_TOOL_GROUPS.find((group) => group.names.includes(name));

/** The heading of the table's section in docs/deploy.md. */
export const WINDOWS_TOOLS_HEADING = '### Tools on Windows';

/** The 1-based line of docs/deploy.md that holds the row for the group `label` inside the "Tools on Windows" section, or undefined. */
export function windowsDocsLine(deployText, label) {
  const lines = deployText.split('\n');
  const from = lines.indexOf(WINDOWS_TOOLS_HEADING);
  if (from === -1) return undefined;
  const to = lines.findIndex((line, i) => i > from && /^#{1,3} /.test(line));
  const end = to === -1 ? lines.length : to;
  const at = lines.findIndex((line, i) => i > from && i < end && line.startsWith(`| ${label} |`));
  return at === -1 ? undefined : at + 1;
}

const IMMICH_CLI = '@immich/cli';

/**
 * The Immich CLI ships inside AIM: an exact-version dependency of the worker, and still installed in the image and the lane from the
 * Dockerfile's `ARG IMMICH_CLI_VERSION=`. The Dockerfile's line is the pin that is edited first (docs/deploy.md); this lists every way the
 * three places can disagree: the worker's package.json (an exact version, no range), the Dockerfile's ARG, and the release the lockfile
 * resolves for the worker. Empty when they all name one release.
 */
export function immichPinProblems({ dockerfile, workerPackage, lockText }) {
  const problems = [];
  const arg = dockerfilePin(dockerfile, 'IMMICH_CLI_VERSION');
  const dep = workerPackage.dependencies?.[IMMICH_CLI];
  if (arg === undefined) problems.push('the Dockerfile has no ARG IMMICH_CLI_VERSION=<version> line');
  if (dep === undefined) {
    problems.push(`apps/worker/package.json has no ${IMMICH_CLI} dependency`);
  } else if (!/^\d+\.\d+\.\d+$/.test(dep)) {
    problems.push(`apps/worker/package.json must pin ${IMMICH_CLI} to an exact version (3.3.5, not a range), not "${dep}"`);
  } else if (arg !== undefined && dep !== arg) {
    problems.push(`apps/worker/package.json pins ${IMMICH_CLI} ${dep} but the Dockerfile has ARG IMMICH_CLI_VERSION=${arg}: bump both together`);
  }
  if (dep !== undefined) {
    const lock = parseLockfile(lockText);
    const locked = lock.importers?.['apps/worker']?.dependencies?.[IMMICH_CLI]?.version;
    if (locked !== dep) problems.push(`the lockfile resolves ${IMMICH_CLI} ${locked ?? '(nothing)'} for the worker, not ${dep}: run corepack pnpm install`);
    if (lock.packages?.[`${IMMICH_CLI}@${dep}`] === undefined) problems.push(`the lockfile has no package entry for ${IMMICH_CLI}@${dep}`);
  }
  return problems;
}

/**
 * The Immich CLI and every package it depends on, as the lockfile's `packages` keys (`name@version`), sorted: the snapshots of
 * `@immich/cli@<release the worker resolves>` followed through their `dependencies` and `optionalDependencies`. Empty when the worker has no CLI.
 */
export function immichClosure(lockText) {
  const lock = parseLockfile(lockText);
  const version = lock.importers?.['apps/worker']?.dependencies?.[IMMICH_CLI]?.version;
  if (version === undefined) return [];
  const seen = new Set();
  const queue = [`${IMMICH_CLI}@${version}`];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (seen.has(id)) continue;
    seen.add(id);
    const snapshot = lock.snapshots?.[id] ?? {};
    for (const group of ['dependencies', 'optionalDependencies']) {
      for (const [name, ref] of Object.entries(snapshot[group] ?? {})) queue.push(`${name}@${ref}`);
    }
  }
  return [...seen].map((id) => baseId(id)).toSorted((x, y) => x.localeCompare(y, 'en'));
}
