import { createWorker } from './app.ts';
import { allowedRootsOf, configDirOf, currentPlatform } from '@aim/core/platform';
import { installSignalHandlers } from './lifecycle.ts';

const platform = currentPlatform();
// A system with no default folders (macOS) refuses to start until both variables are set (design 5.1).
allowedRootsOf(process.env, platform);

const worker = await createWorker({
  configDir: configDirOf(process.env, platform),
  env: process.env,
});
installSignalHandlers(worker, 30_000);
