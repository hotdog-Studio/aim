import type { Platform } from '@aim/core/platform';

/** Where the worker listens when `AIM_WORKER_URL` does not say: the port the image has always used. */
const DEFAULT_PORT = 8001;

/**
 * The port the worker listens on (always on the loopback address): the one in `AIM_WORKER_URL`, the setting the web and the stop
 * command reach the worker through, so one setting names both ends. Unset, empty, not a URL, without a port or with port 0: 8001.
 */
export function workerPortOf(env: NodeJS.ProcessEnv): number {
  const url = env.AIM_WORKER_URL;
  if (url === undefined || url === '') return DEFAULT_PORT;
  try {
    const port = Number(new URL(url).port);
    return Number.isInteger(port) && port > 0 ? port : DEFAULT_PORT;
  } catch {
    return DEFAULT_PORT;
  }
}

/** The signals that start the graceful shutdown. On Windows SIGBREAK is Ctrl+Break and SIGHUP is the console window being closed (the process gets about 5 s then, design 5.6). */
export function stopSignalsOf(platform: Platform): NodeJS.Signals[] {
  return platform === 'win32' ? ['SIGTERM', 'SIGINT', 'SIGBREAK', 'SIGHUP'] : ['SIGTERM', 'SIGINT'];
}
