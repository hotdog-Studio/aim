import { createWorker } from './app.ts';
import type { WorkerHandle } from './app.ts';
import { startFailure } from './config-dir.ts';
import { allowedRootsOf, configDirOf, currentPlatform } from '@aim/core/platform';
import { stopSignalsOf, workerPortOf } from './entry-config.ts';
import { installStopHandlers, watchParentPipe } from './lifecycle.ts';
import type { StopHandlers } from './lifecycle.ts';
import { bundledDirOf, checkoutHasFetch, configureTools } from './tools.ts';
import { appDirOf, helperPathOf } from './win-helper.ts';

const platform = currentPlatform();
// A system with no default folders (macOS) refuses to start until both variables are set (design 5.1).
allowedRootsOf(process.env, platform);

const configDir = configDirOf(process.env, platform);
// Every tool name resolves through the tools folder (`AIM_TOOLS_DIR`, else `<config folder>/tools`) before PATH (design 5.5).
configureTools({ configDir, env: process.env, platform });

// The stop handlers are installed once the worker exists; `POST /shutdown` goes through them, so the route and the signals share
// one "already stopping" state. The API only starts answering inside createWorker's last step, and the handlers go in before
// the next macrotask, so no request can find this unset.
const stopper: { handlers?: StopHandlers } = {};
let worker: WorkerHandle;
try {
  worker = await createWorker({
    configDir,
    env: process.env,
    platform,
    // Whether this worker runs from a checkout that has `scripts/tools-fetch.mjs`: only there does a missing tool say to run `corepack pnpm tools:fetch`.
    toolFetch: { arch: process.arch, checkout: checkoutHasFetch(), bundled: bundledDirOf(process.env, platform) !== undefined },
    // The port of AIM_WORKER_URL, the setting the web and the stop command reach the worker through (8001 when it names none).
    port: workerPortOf(process.env),
    // `<appDir>/helper/aim-helper.exe`, `appDir` being the folder that holds `worker/` in the build folder; AIM_HELPER_PATH wins.
    helperPath: helperPathOf(appDirOf(import.meta.dirname), process.env),
    requestStop: (source) => stopper.handlers?.requestStop(source) ?? false,
  });
} catch (e) {
  // A second AIM on this config folder (exit 3), or a Windows config folder that could not be made private (exit 1): a plain
  // message and nothing else started. Any other failure is a crash with its stack.
  const failure = startFailure(e);
  if (failure === undefined) throw e;
  console.error(failure.message);
  process.exit(failure.code);
}
stopper.handlers = installStopHandlers(worker, 30_000, stopSignalsOf(platform));
// Off Windows the supervisor gives its children a pipe as standard input and sets AIM_PARENT_WATCH=1: when that pipe ends the supervisor is gone (even
// killed outright) and the worker stops in order, as it does for a signal (design 6.2).
watchParentPipe(process.env, () => process.stdin, stopper.handlers.requestStop);
