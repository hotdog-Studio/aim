// What scripts/smoke.mjs reads from its environment, and the few decisions it takes from what it reads (Task 191, design 5.7).
// The image smoke (`preflight:image`) sets none of the new variables, so every default here is the literal the smoke used before
// they existed; scripts/smoke-options.test.mjs pins that. A native run (scripts/preflight-native.mjs) sets all three.
import path from 'node:path';

/**
 * The smoke's settings from `env`, with the repo at `root`:
 * `SMOKE_URL` (default http://127.0.0.1:8000), `SMOKE_IMAGE` (default `aim`), `SMOKE_EXPORT_ROOT` (the folder exporter's root as the
 * worker sees it; default `/import`), `SMOKE_IMPORT_DIR` (the same folder as this script sees it; default `<root>/e2e/import`) and
 * `SMOKE_NATIVE` (`1` for a run against a build folder started on this machine: it skips the checks that need the image).
 * An empty variable counts as unset.
 */
export function smokeOptions(env, root) {
  const set = (name) => (env[name] === undefined || env[name] === '' ? undefined : env[name]);
  return {
    baseUrl: set('SMOKE_URL') ?? 'http://127.0.0.1:8000',
    image: set('SMOKE_IMAGE') ?? 'aim',
    exportRoot: set('SMOKE_EXPORT_ROOT') ?? '/import',
    importDir: set('SMOKE_IMPORT_DIR') ?? path.join(root, 'e2e', 'import'),
    native: set('SMOKE_NATIVE') === '1',
  };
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
