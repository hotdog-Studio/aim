// The real-tool lane's suites: every worker test file that runs against a real external binary and skips
// itself when the binary is absent. scripts/preflight-lane.mjs (Jenkins' "Run Real-Tool Tests") runs exactly these in the lane image;
// scripts/lane-suites.test.mjs fails when a test file calls `commandExists(` and is on neither list, so a new real-tool suite cannot
// be left out of the gate by forgetting it here.

/** Paths from the repo root. */
export const LANE_SUITES = [
  'apps/worker/src/exiftool-options.lane.test.ts',
  'apps/worker/src/exporters/ascmhl.test.ts',
  'apps/worker/src/exporters/folder.test.ts',
  'apps/worker/src/exporters/immich-cli.lane.test.ts',
  'apps/worker/src/exporters/rclone.contract.test.ts',
  'apps/worker/src/exporters/rclone.test.ts',
  'apps/worker/src/exporters/restic.contract.test.ts',
  'apps/worker/src/exporters/restic.lane.test.ts',
  'apps/worker/src/rclone/rcd.test.ts',
  'apps/worker/src/rclone/shared.test.ts',
  'apps/worker/src/sources/rclone.importer.test.ts',
  'apps/worker/src/sources/rclone.test.ts',
  'apps/worker/src/thumbs.test.ts',
  'apps/worker/src/transforms/dng.lane.test.ts',
  'apps/worker/src/transforms/exit-check.lane.test.ts',
  'apps/worker/src/transforms/focus-stack.lane.test.ts',
  'apps/worker/src/transforms/hdr.lane.test.ts',
  'apps/worker/src/transforms/heif.lane.test.ts',
  'apps/worker/src/transforms/panorama.lane.test.ts',
  'apps/worker/src/transforms/timelapse.lane.test.ts',
  'apps/worker/src/transforms/video.lane.test.ts',
];

/**
 * The time a `beforeAll`/`beforeEach`/`afterAll`/`afterEach` hook may take in a real-tool lane run, in ms: vitest's `--hookTimeout`. Ten seconds is vitest's default, for hooks that
 * do nothing; a hook here builds its fixtures with real programs (a focus bracket, a card of files, an rclone daemon) and the Windows agent has two cores and was measured about 2.5 times slower for a mostly sequential stage and 8 to 10 times
 * slower for parallel work, than the development PC (`makeFocusBracket` in a `beforeAll` timed out at 10 s). 180 s is the suites' own test bound (their `describe` option
 * `timeout`, which bounds the TESTS and not the hooks). One place decides it for both lanes (scripts/lane-run.mjs, scripts/preflight-lane-native.mjs).
 */
export const LANE_HOOK_TIMEOUT_MS = 180_000;

/**
 * What a command sets in the environment of the vitest run that IS the real-tool lane on this PC (`preflight:lane:native`). The worker project's
 * setup file (apps/worker/test/hermetic-tools.ts) drops `AIM_BUNDLED_TOOLS_DIR` from every test file of every other run, a lane suite among them: the
 * unit run (`corepack pnpm test`, the gate's `test:ci`) starts no program from the fetched folder (a program on PATH is still found), and a lane suite's real-tool cases run once, in the
 * lane. One place decides it: a lane suite keeps the fetched tools only when this variable is set to 1. The gate hands the tools folder to every stage
 * of the Windows half (the native smoke and the lane need it); this is how the unit stage, which is the same worker project, does not use it.
 */
export const LANE_RUN_ENV = { AIM_REAL_TOOL_LANE: '1' };

/**
 * Test files that call `commandExists(` and are NOT lane suites, with the reason: they test the lookup itself, only stub it, or need a program the lane image does not have.
 * (apps/worker/src/transforms/preview-jpeg.lane.test.ts runs only on the owner's own RAW and 3D files, which a clean checkout does not have, so it is not a lane suite at all.)
 */
export const NOT_LANE_SUITES = {
  'apps/worker/src/sys.test.ts': 'tests commandExists itself',
  'apps/worker/src/sources/udisks.real.test.ts': 'the lane image has no udisks; it runs on a Linux desktop that has it',
};

/**
 * Cases the lane may skip on purpose: they need the owner's own camera files (test/fixtures/media, never committed). Each is matched
 * against "<file> <case name>" and must match a title in a LANE_SUITES file (lane-suites.test.mjs), so an entry cannot outlive its test.
 * Anything else skipped in the lane is a red build.
 */
export const LANE_ALLOWED_SKIPS = [
  /the owner's RAW files/,
  /converts the phone HEIC with its capture time and camera/,
  /converts or passes through the camera HIF, with its capture time when converted/,
];

/**
 * Whether a JUnit `classname` (`file`) is the lane suite `suite`: vitest names the file relative to the project's root (src/...) or to the
 * repo's (apps/worker/src/...), and either spelling is that suite.
 */
export function sameSuite(file, suite) {
  const posix = file.replaceAll('\\', '/');
  return posix !== '' && (suite.endsWith(posix) || posix.endsWith(suite));
}

/**
 * What the real-tool lane may leave unrun on Windows (`junit-skips.mjs --lane --allow=windows`): what CANNOT exist there, not what
 * is red (a red case is fixed, never listed). Each entry names its suite (a lane suite) and the reason, and is one of two shapes:
 * - a case: `title`, a pattern for the one case's title; only that case may skip, and the suite's other cases must run;
 * - a whole suite: `whole: true` and no title; the suite has no Windows form, so every case of it may skip and it may run none, and the report still lists it
 *   with why it ran nothing. `WINDOWS_WHOLE_SUITES` lists these; the Linux lane never allows it (a suite that ran no case there is a red build).
 * scripts/lane-suites.test.mjs fails an entry with no reason, in no lane suite, with neither shape (or both), or a case entry whose title is no longer in its suite.
 */
export const WINDOWS_ALLOWED_SKIPS = [
  {
    suite: 'apps/worker/src/transforms/heif.lane.test.ts',
    title: /the HEIC\/HEIF transform over files heif-enc makes/,
    reason: "heif-enc has no Windows build, so the lane's HEICs, among them the only 10-bit files, cannot be made there; the built-in decoder's own cases (the describe before this one in the same file) run on Windows over committed files, and only Linux judges its 10-bit pictures.",
  },
  {
    suite: 'apps/worker/src/exporters/ascmhl.test.ts',
    title: /takes the folder name from the root, whatever characters it has/,
    reason: 'The root is named "My: Trip?"; Windows file systems refuse a folder with a colon or a question mark in its name, so the case has no Windows form.',
  },
  {
    suite: 'apps/worker/src/exporters/restic.lane.test.ts',
    title: /fails a file restic cannot read with its message/,
    reason: 'This case makes the file unreadable with mode 000, which Windows does not have. So this case has no Windows form, and no Windows case stands in for it: a file restic cannot read does exist there (a deny entry, an exclusive lock), but nothing here asserts the message restic gives for one.',
  },
  {
    suite: 'apps/worker/src/exiftool-options.lane.test.ts',
    whole: true,
    reason: "The suite starts ExifTool on the Perl that the Linux app ships, found in the folder of the Linux tools that the lane image fetched; the Windows app's ExifTool is a program of its own, no Perl is fetched there, and the Windows lane has no such folder, so the suite has no Windows form. It skips whole where the folder has no Perl set, so on Windows it runs no case, and a Linux lane in which it runs no case fails.",
  },
];

/**
 * The suites that start Hugin's programs (the HDR merge, the focus stack, the panorama and the exit check, which runs all of them). Hugin's only
 * Windows file is an MSI that `corepack pnpm tools:fetch` unpacks with `msiexec /a`, which may not work on a given PC; when the last fetch
 * recorded that it did not, these suites skip themselves (they skip when a Hugin program is missing) and `junit-skips.mjs --allow=windows-no-hugin`
 * lets them, whole and with that reason only: ANY case of these suites may skip then, not only one that needs a missing Hugin program, and the exit check,
 * which also covers ffmpeg, dnglab and restic, may skip whole, so in that state the exit check gives no coverage of the others. scripts/lane-suites.test.mjs
 * fails when this list and the suites that ask for Hugin differ.
 */
export const HUGIN_SUITES = [
  'apps/worker/src/transforms/exit-check.lane.test.ts',
  'apps/worker/src/transforms/focus-stack.lane.test.ts',
  'apps/worker/src/transforms/hdr.lane.test.ts',
  'apps/worker/src/transforms/panorama.lane.test.ts',
];

/**
 * `{ test(text) }` matchers for `entries`, to be used where a list of patterns is (`text` is "<file> <case name>"): the suite must match too. An entry with a title allows the
 * cases that title matches; a whole-suite entry (`whole: true`, no title) allows every case of its suite.
 */
export function allowedSkipMatchers(entries) {
  return entries.map(({ suite, title }) => ({
    test: (text) => {
      const space = text.indexOf(' ');
      return space > 0 && sameSuite(text.slice(0, space), suite) && (title === undefined || title.test(text.slice(space + 1)));
    },
  }));
}

/** The suites of `WINDOWS_ALLOWED_SKIPS` that have no Windows form (`whole: true`): they may run no case in the Windows lane, each with its reason in the list. */
export const WINDOWS_WHOLE_SUITES = WINDOWS_ALLOWED_SKIPS.filter((entry) => entry.whole === true).map((entry) => entry.suite);
