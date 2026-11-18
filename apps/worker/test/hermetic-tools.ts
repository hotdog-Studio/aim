// Setup of the worker project, run before each test file: the unit run starts no program that ships with AIM. Only the real-tool lane
// (`corepack pnpm preflight:lane:native`, which sets scripts/lane-suites.mjs `LANE_RUN_ENV`) runs the lane suites with the fetched tools.
//
// On Windows `corepack pnpm tools:fetch` puts rclone, ffmpeg, restic, dnglab and Hugin in `vendor/tools/win32-x64`, and the resolver (tools.ts)
// looks there after the tools folder and before PATH, whether the checkout fetched them or `AIM_BUNDLED_TOOLS_DIR` names that folder (the local
// gate sets it for every stage). A unit test that never meant to run a program (`GET /rclone/remotes` "without rclone", the importer's
// thumbnails, the shutdown and test-hook suites) then found the real one and started it. Starting rclone.exe takes a fraction of a second on an
// idle PC and seconds on a busy one, and the unit run is a busy one: with its lane suites inside, a new rclone.exe was seen silent for 11 to 13 s in 2 of 5
// measured runs (the gate of `d1325da` failed at the 10 s bound, that of `5f3b0ff` at the 15 s bound of the sftp helper), and a test canary started
// about five times slower while one of Hugin's programs was alive. That is a correlation (the lane suites' Hugin, restic and rclone ran beside eleven
// busy workers; paging and Defender were not examined), not a shown mechanism. The same suites run again, alone, in the lane.
//
// `AIM_BUNDLED_TOOLS_DIR` set to nothing is the convention for "no fetched tools here" (tools.ts, `bundledDirOf`). A file listed in
// scripts/lane-suites.mjs (the suites that run against real binaries and skip when there are none) keeps the environment it was started with only
// when the run is the lane; in any other run it gets none, like every other file, and stands in for whatever it needs of a tool, as it does on Linux.
import { hermeticTools } from './helpers/hermetic.ts';

hermeticTools(expect.getState().testPath, process.env);

// The three variables that make the worker's folder rules desktop rules (AIM_DESKTOP=1, AIM_ALLOWED_ROOTS=* or unset in desktop mode, AIM_IMPORT_ROOT)
// start unset in every test file, so a developer's shell that has them set does not turn a test that takes the default `process.env`
// (`listDirs`, `underAllowedRoots`) into an any-folder run. A test that wants one sets it itself (`vi.stubEnv`, or an env it passes).
for (const name of ['AIM_DESKTOP', 'AIM_IMPORT_ROOT', 'AIM_ALLOWED_ROOTS']) delete process.env[name];
