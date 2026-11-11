// The real-tool lane's suites (Task 171, D25, SC-01): every worker test file that runs against a real external binary and skips
// itself when the binary is absent. scripts/preflight-lane.mjs (Jenkins' "Run Real-Tool Tests") runs exactly these in the lane image;
// scripts/lane-suites.test.mjs fails when a test file calls `commandExists(` and is on neither list, so a new real-tool suite cannot
// be left out of the gate by forgetting it here.

/** Paths from the repo root. */
export const LANE_SUITES = [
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
 * Test files that call `commandExists(` and are NOT lane suites, with the reason: they test the lookup itself or only stub it.
 * (apps/worker/src/transforms/preview-jpeg.lane.test.ts runs only on the owner's own RAW and 3D files, which a clean checkout does not have, so it is not a lane suite at all.)
 */
export const NOT_LANE_SUITES = {
  'apps/worker/src/sys.test.ts': 'tests commandExists itself',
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
