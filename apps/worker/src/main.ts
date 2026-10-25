import { createWorker } from './app.ts';

// Signal handlers (graceful shutdown) arrive in Task 25.
const worker = await createWorker({
  configDir: process.env.AIM_CONFIG_DIR ?? '/config',
  env: process.env,
});
console.log('worker listening on 127.0.0.1:' + worker.port);
