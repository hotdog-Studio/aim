// Setup of the worker project, run before each test file: a unit suite starts no program that ships with AIM; the real-tool lane suites do.
//
// On Windows `corepack pnpm tools:fetch` puts rclone, ffmpeg, restic, dnglab and Hugin in `vendor/tools/win32-x64`, and the resolver (tools.ts)
// looks there after the tools folder and before PATH, whether the checkout fetched them or `AIM_BUNDLED_TOOLS_DIR` names that folder (the local
// gate sets it for every stage). A unit test that never meant to run a program (`GET /rclone/remotes` "without rclone", the importer's
// thumbnails, the shutdown and test-hook suites) then found the real one and started it. Starting rclone.exe takes a fraction of a second on an
// idle PC and seconds, once more than 10, on a busy one (the whole project run is a busy one), so that test went red on the load of the machine.
//
// `AIM_BUNDLED_TOOLS_DIR` set to nothing is the convention for "no fetched tools here" (tools.ts, `bundledDirOf`). A file listed in
// scripts/lane-suites.mjs (the suites that run against real binaries and skip when there are none) keeps the environment it was started with, so
// the lane still runs with the real tools; every other file gets none, and stands in for whatever it needs of a tool, as it does on Linux.
import { hermeticTools } from './helpers/hermetic.ts';

hermeticTools(expect.getState().testPath, process.env);
