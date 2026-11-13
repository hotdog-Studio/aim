import { resolveTool } from '../../apps/worker/src/tools.ts';

/**
 * The absolute path of the real program `name` for a test that starts it with `execFile` or `spawn` itself (the real-tool suites and the
 * media generators of `transform-media.ts`): found by the product's own rules (`resolveTool`: the tools folder, what ships with AIM and
 * `corepack pnpm tools:fetch` put in the checkout, then PATH; PATHEXT on Windows; never a `.cmd`), never a bare name that only PATH could
 * answer and never a fixed POSIX path. A suite guards itself with `commandExists`, which asks the same resolver, so this throws only when
 * the guard was skipped or the program is a shim AIM cannot run.
 */
export async function realToolFile(name: string): Promise<string> {
  const found = await resolveTool(name);
  if (found === undefined) throw new Error(`${name} was not found in the tools folder, what ships with AIM, or PATH`);
  if (!found.runnable) throw new Error(`${name} was found at ${found.path}, but it is a .cmd shim AIM cannot run`);
  if (found.entry === true) throw new Error(`${name} ships with AIM as a Node package (${found.path}), not as a program`);
  return found.path;
}
