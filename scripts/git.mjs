// git.mjs — one place that runs `git` for the repo's own scripts (check-rulings, check-state-fetches, scripts/sdd/*).
import { execFileSync } from 'node:child_process';

/** Runs `git <args>` in `cwd` and returns stdout; a non-zero exit throws with git's stderr. */
export function git(cwd, args, { okCodes = [0] } = {}) {
  try {
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- git on the developer's PATH; these are tooling scripts, never run by the product
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }); // NOSONAR S4036: tooling script run by hand on a developer machine
  } catch (e) {
    if (okCodes.includes(e.status)) return e.stdout;
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${String(e.stderr ?? e.message).trim()}`, { cause: e });
  }
}
