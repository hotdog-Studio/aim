// What scripts/smoke.mjs reads from its environment, and the few decisions it takes from what it reads (Task 191, design 5.7).
// The image smoke (`preflight:image`) sets none of the new variables, so every default here is the literal the smoke used before
// they existed; scripts/smoke-options.test.mjs pins that. A native run (scripts/preflight-native.mjs) sets all three.
import path from 'node:path';

/**
 * The smoke's settings from `env`, with the repo at `root`:
 * `SMOKE_URL` (default http://127.0.0.1:8000), `SMOKE_IMAGE` (default `aim`), `SMOKE_EXPORT_ROOT` (the folder exporter's root as the
 * worker sees it; default `/import`), `SMOKE_IMPORT_DIR` (the same folder as this script sees it; default `<root>/e2e/import`) and
 * `SMOKE_NATIVE` (`1` for a run against a build folder started on this machine: it skips the checks that need the image),
 * `SMOKE_RCLONE_DIR` (native only: the folder the `local:` rclone exporter writes to, in the run's own temp folder) and `SMOKE_CONFIG_DIR`
 * (native only: the AIM's config folder, so the smoke looks for programs where that AIM does) and `SMOKE_FAKE_DIR` (native only: the AIM's fake
 * devices folder, where the smoke makes the card of its one video clip) and `SMOKE_USERNAME` with `SMOKE_PASSWORD` (the user the AIM under test already has, made
 * from `AIM_USERNAME` and `AIM_PASSWORD`: the smoke then skips the setup page, which the desktop app closes to a browser, and signs in as that user; both or neither).
 * An empty variable counts as unset.
 */
export function smokeOptions(env, root) {
  const set = (name) => (env[name] === undefined || env[name] === '' ? undefined : env[name]);
  // One of the two would make the smoke sign in as a user it made itself, silently: both or neither.
  if ((set('SMOKE_USERNAME') === undefined) !== (set('SMOKE_PASSWORD') === undefined)) throw new Error('SMOKE_USERNAME and SMOKE_PASSWORD are set together or not at all: only one of them is set');
  return {
    baseUrl: set('SMOKE_URL') ?? 'http://127.0.0.1:8000',
    image: set('SMOKE_IMAGE') ?? 'aim',
    exportRoot: set('SMOKE_EXPORT_ROOT') ?? '/import',
    importDir: set('SMOKE_IMPORT_DIR') ?? path.join(root, 'e2e', 'import'),
    native: set('SMOKE_NATIVE') === '1',
    rcloneDir: set('SMOKE_RCLONE_DIR'),
    configDir: set('SMOKE_CONFIG_DIR'),
    fakeDir: set('SMOKE_FAKE_DIR'),
    username: set('SMOKE_USERNAME'),
    password: set('SMOKE_PASSWORD'),
  };
}

/** The programs a native run starts through the real app: ffmpeg (the thumbnail, the video transform), ffprobe (the transform's probe) and rclone (the `local:` exporter). */
export const NATIVE_TOOLS = ['ffmpeg', 'ffprobe', 'rclone'];

/**
 * The one plain message for the programs a native run needs and cannot find (it never skips): where to get them on this platform. `missing` holds names
 * of `NATIVE_TOOLS`. Windows points at docs/deploy.md, "Tools on Windows", and the ways AIM finds a program there.
 */
export function missingToolsMessage(platform, missing) {
  const need = `The native smoke test needs ${NATIVE_TOOLS.join(', ')} and cannot find: ${missing.join(', ')}.`;
  if (platform === 'win32') {
    return `${need} Install them as docs/deploy.md, "Tools on Windows" says: run \`corepack pnpm tools:fetch\` in this checkout, or put the programs in AIM's tools folder or on PATH, or set AIM_BUNDLED_TOOLS_DIR to a folder that another checkout's fetch filled.`;
  }
  if (platform === 'linux') return `${need} Install the packages (Debian and Ubuntu: apt install ffmpeg rclone) or put the programs on PATH.`;
  return `${need} Install them and put them on PATH.`;
}

/** How a folder of the import tree is named in a log line: relative to the repo with forward slashes when it lies inside it, else as it is. */
export function shownPath(root, target) {
  const relative = path.relative(root, target);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return target;
  return relative.split(path.sep).join('/');
}

/** True when `tools` (the `health.tools` of GET /api/state) lists `name` as found. */
export function toolFound(tools, name) {
  return Array.isArray(tools) && tools.some((tool) => tool?.name === name && tool.found === true);
}

/**
 * The text of the problem when a Windows run reports that the helper is missing, else undefined. `notificationsJson` is the
 * answer of GET /api/notifications as text: the worker raises the "Windows helper is missing" system.error there. Off Windows the
 * helper does not exist and nothing is checked.
 */
export function helperProblem(platform, notificationsJson) {
  if (platform !== 'win32') return undefined;
  return notificationsJson.includes('Windows helper') ? 'the worker reports a problem with the Windows helper (is helper/aim-helper.exe in the build folder?)' : undefined;
}
