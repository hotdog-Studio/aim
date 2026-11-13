import path from 'node:path';
import { createWorker } from './app.ts';
import type { WorkerHandle } from './app.ts';
import { startFailure } from './config-dir.ts';
import { allowedRootsOf, configDirOf, currentPlatform } from '@aim/core/platform';
import { installSignalHandlers } from './lifecycle.ts';
import { configureTools } from './tools.ts';
import { helperPathOf } from './win-helper.ts';

const platform = currentPlatform();
// A system with no default folders (macOS) refuses to start until both variables are set (design 5.1).
allowedRootsOf(process.env, platform);

const configDir = configDirOf(process.env, platform);
// Every tool name resolves through the tools folder (`AIM_TOOLS_DIR`, else `<config folder>/tools`) before PATH (design 5.5).
configureTools({ configDir, env: process.env, platform });

let worker: WorkerHandle;
try {
  worker = await createWorker({
    configDir,
    env: process.env,
    platform,
    // `<appDir>/helper/aim-helper.exe`, `appDir` being the folder that holds `worker/` in the build folder; AIM_HELPER_PATH wins.
    helperPath: helperPathOf(path.dirname(import.meta.dirname), process.env),
  });
} catch (e) {
  // A second AIM on this config folder (exit 3), or a Windows config folder that could not be made private (exit 1): a plain
  // message and nothing else started. Any other failure is a crash with its stack.
  const failure = startFailure(e);
  if (failure === undefined) throw e;
  console.error(failure.message);
  process.exit(failure.code);
}
installSignalHandlers(worker, 30_000);
