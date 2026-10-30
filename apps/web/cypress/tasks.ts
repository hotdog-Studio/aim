// The e2e suite's node side: the `cy.task` handlers cypress.config.ts registers (R182). A path a
// spec passes is relative to the REPO root, where the e2e stack's binds live (`e2e/import/<root>`
// is the container's `/import/<root>`), and must stay under `e2e/`. There is no rm or chmod: on
// Jenkins what the stack wrote is root-owned, out of the agent user's reach.
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const isNotFound = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === 'ENOENT';

// A type, not an interface: Cypress's task map wants the index signature only a type literal has.
export type E2eTasks = {
  /** Every file under `dir`, as sorted POSIX paths relative to it; none when `dir` does not exist. */
  readTree(dir: string): Promise<string[]>;
  /** Whether anything (file or directory) is at `p`. */
  exists(p: string): Promise<boolean>;
};

export function e2eTasks(repoRoot: string): E2eTasks {
  const e2eDir = path.join(repoRoot, 'e2e');
  const resolve = (p: string): string => {
    const abs = path.resolve(repoRoot, p);
    const rel = path.relative(e2eDir, abs);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error(`cy.task paths stay under e2e/ (relative to the repo root): ${p}`);
    }
    return abs;
  };

  return {
    async readTree(dir) {
      const root = resolve(dir);
      try {
        const entries = await readdir(root, { recursive: true, withFileTypes: true });
        return entries
          .filter((e) => e.isFile())
          .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
          .sort((a, b) => a.localeCompare(b));
      } catch (e) {
        if (isNotFound(e)) return [];
        throw e;
      }
    },
    async exists(p) {
      try {
        await stat(resolve(p));
        return true;
      } catch (e) {
        if (isNotFound(e)) return false;
        throw e;
      }
    },
  };
}
