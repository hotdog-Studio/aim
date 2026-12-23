import { exiftoolPath } from 'exiftool-vendored';
import { createWorker } from './app.ts';
import type { WorkerHandle } from './app.ts';
import { startFailure } from './config-dir.ts';
import { allowedRootsOf, configDirOf, currentPlatform, isDesktop } from '@aim/core/platform';
import { setExiftoolSetup } from './dates.ts';
import { prepareExiftool } from './exiftool-options.ts';
import { stopSignalsOf, workerPortOf } from './entry-config.ts';
import { finishingSender } from './finishing.ts';
import { installStopHandlers, watchParentPipe } from './lifecycle.ts';
import type { StopHandlers } from './lifecycle.ts';
import { NO_TIME_LIMIT, PARENT_GONE_QUIT_MS } from './timing.ts';
import { bundledDirOf, checkoutHasFetch, configureTools, resolveTool } from './tools.ts';
import { appDirOf, helperPathOf } from './win-helper.ts';

const platform = currentPlatform();
// A system with no default folders (macOS) refuses to start until both variables are set.
allowedRootsOf(process.env, platform);

const configDir = configDirOf(process.env, platform);
// Every tool name resolves through the tools folder (`AIM_TOOLS_DIR`, else `<config folder>/tools`) before PATH.
configureTools({ configDir, env: process.env, platform });
// A Linux desktop runs ExifTool on the app's own Perl, found once here; without it ExifTool is reported missing and a read says so (exiftool-options.ts). Elsewhere this sets nothing.
await prepareExiftool({ platform, desktop: isDesktop(process.env), resolveTool, script: () => exiftoolPath(), apply: setExiftoolSetup });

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
    requestStop: (source, options) => stopper.handlers?.requestStop(source, options) ?? false,
    // Started by the supervisor (scripts/start.mjs) the worker has a channel to it: while a stop waits for the file in flight it says so there, once a second.
    reportFinishing: finishingSender(process),
  });
} catch (e) {
  // A second AIM on this config folder (exit 3), a config folder that could not be made private or a desktop start on macOS (exit 1): a plain
  // message and nothing else started. Any other failure is a crash with its stack.
  const failure = startFailure(e);
  if (failure === undefined) throw e;
  console.error(failure.message);
  process.exit(failure.code);
}
// An orderly stop waits for the file in flight with no time limit; Quit now (POST /shutdown with { now: true }) ends the wait. The supervisor ends a worker that stops giving signs of life.
stopper.handlers = installStopHandlers(worker, NO_TIME_LIMIT, stopSignalsOf(platform));
// Off Windows the supervisor gives its children a pipe as standard input and sets AIM_PARENT_WATCH=1: when that pipe ends the supervisor is gone (even
// killed outright) and the worker stops in order, as it does for a signal.
// Nobody counts the wait for the file in flight then, so the worker gives it 30 s and then does what Quit now does (the app's next start waits 60 s for this run).
watchParentPipe(process.env, () => process.stdin, stopper.handlers.requestStop, { quitNowAfterMs: PARENT_GONE_QUIT_MS, log: (line) => console.log(line) });
