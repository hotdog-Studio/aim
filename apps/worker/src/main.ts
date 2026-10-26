import { createWorker } from './app.ts';
import { installSignalHandlers } from './lifecycle.ts';

const worker = await createWorker({
  configDir: process.env.AIM_CONFIG_DIR ?? '/config',
  env: process.env,
});
installSignalHandlers(worker, 30_000);
