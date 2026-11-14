// The decision of apps/worker/test/hermetic-tools.ts, apart from the setup file so that a test can drive it.
import { fileURLToPath } from 'node:url';

interface LaneSuites {
  LANE_SUITES: readonly string[];
  LANE_RUN_ENV: Readonly<Record<string, string>>;
  sameSuite(file: string, suite: string): boolean;
}

/** The lane's own list (scripts/lane-suites.mjs): what the lane runs and what keeps the real tools are one list. */
export const lane = (await import(new URL('../../../../scripts/lane-suites.mjs', import.meta.url).href)) as LaneSuites;

/** Whether the test file `file` is a real-tool lane suite. A file with no name is an error: a unit run must not strip the tools from the lane by guessing. */
export function isLaneSuite(file: string | undefined): boolean {
  if (file === undefined || file === '') throw new Error('hermetic-tools: the test file of this setup is unknown');
  return lane.LANE_SUITES.some((suite) => lane.sameSuite(file, suite));
}

/** Whether `env` says that this run is the real-tool lane (`LANE_RUN_ENV`, set by `preflight:lane:native` and nothing else). */
export function isLaneRun(env: NodeJS.ProcessEnv): boolean {
  return Object.entries(lane.LANE_RUN_ENV).every(([name, value]) => env[name] === value);
}

/**
 * Sets `AIM_BUNDLED_TOOLS_DIR` to nothing in `env` ("no fetched tools here", tools.ts `bundledDirOf`) unless `file` is a lane suite AND this run is the lane,
 * which keeps `env` as it is. The unit run starts no program that ships with AIM, a lane suite's real-tool cases included: they skip there when the fetched folder is the only source of tools.
 */
export function hermeticTools(file: string | undefined, env: NodeJS.ProcessEnv): void {
  if (!(isLaneSuite(file) && isLaneRun(env))) env.AIM_BUNDLED_TOOLS_DIR = '';
}

/** The absolute path of a repo file, as vitest names a test file (forward slashes). */
export const repoFile = (relative: string): string => fileURLToPath(new URL(`../../../../${relative}`, import.meta.url)).replaceAll('\\', '/');
