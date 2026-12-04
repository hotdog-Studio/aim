// The shell's own requests (the health route and the proof, `fetch` of the main process) go to 127.0.0.1. Node's `fetch` follows `HTTP_PROXY`/`HTTPS_PROXY` only under
// `NODE_USE_ENV_PROXY=1` (the worker says the same of its own: `proxyWarnings`), and then sends loopback requests to the proxy too unless `NO_PROXY` exempts them: the shell would wait for
// an answer from a proxy that cannot reach AIM's loopback and say "AIM did not answer within 180 seconds". So the shell exempts 127.0.0.1 in its own environment before its first request
// (the server it starts inherits the same). Plain logic: the environment comes in as a parameter.

/** The loopback address every request of the shell goes to. */
const LOOPBACK = '127.0.0.1';

/** Adds 127.0.0.1 to `NO_PROXY` (and `no_proxy`) in `env` when the proxy switch is on and nothing there exempts it already (`*` and `127.0.0.1` do). Changes nothing otherwise. */
export function exemptLoopback(env: NodeJS.ProcessEnv): void {
  if (env.NODE_USE_ENV_PROXY !== '1') return;
  const current = env.NO_PROXY ?? env.no_proxy ?? '';
  const entries = current
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  if (entries.some((entry) => entry === '*' || entry === LOOPBACK)) return;
  const next = [...entries, LOOPBACK].join(',');
  env.NO_PROXY = next;
  env.no_proxy = next;
}
