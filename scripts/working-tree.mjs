// The tree the next commit would hold, for the runners that send the checkout into a container (scripts/preflight-loop.mjs,
// scripts/preflight-lane.mjs): tracked changes and new files, .gitignore and the clean filters applied. It is written through a
// throwaway copy of the index, so the real index, the working tree and the refs stay as they are (only loose objects are added).
// On Jenkins the working tree is the commit, so there it is HEAD's tree.
import { copyFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/**
 * `runSync` is scripts/run.mjs's, `root` the repo root. Resolves nothing: returns the tree's object id, throws when git fails.
 */
export function workingTree(runSync, root) {
  /** `git <args>` with `env` laid over the process's; its trimmed stdout. */
  const git = (args, env = {}) => {
    const res = runSync('git', args, { env });
    if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.error?.message}`);
    return res.stdout.trim();
  };
  const index = path.join(os.tmpdir(), `aim-tree-index-${randomBytes(4).toString('hex')}`);
  const real = path.resolve(root, git(['rev-parse', '--git-path', 'index']));
  if (existsSync(real)) copyFileSync(real, index);
  try {
    const env = { GIT_INDEX_FILE: index };
    git(['add', '--all'], env);
    return git(['write-tree'], env);
  } finally {
    rmSync(index, { force: true });
  }
}
