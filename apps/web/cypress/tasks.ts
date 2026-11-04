// The e2e suite's node side: the `cy.task` handlers cypress.config.ts registers (R182). A path a
// spec passes is relative to the REPO root, where the e2e stack's binds live (`e2e/import/<root>`
// is the container's `/import/<root>`), and must stay under `e2e/`. There is no rm or chmod: on
// Jenkins what the stack wrote is root-owned, out of the agent user's reach.
import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const isNotFound = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === 'ENOENT';
const execFileAsync = promisify(execFile);

/** What `stackSql` answers: the rows of a query, or how many rows a change touched. */
export interface StackSqlResult {
  rows: unknown[];
  changes: number;
}

// A type, not an interface: Cypress's task map wants the index signature only a type literal has.
export type E2eTasks = {
  /** Every file under `dir`, as sorted POSIX paths relative to it; none when `dir` does not exist. */
  readTree(dir: string): Promise<string[]>;
  /** Whether anything (file or directory) is at `p`. */
  exists(p: string): Promise<boolean>;
  /**
   * One SQL statement on the stack's database (`/config/aim.db`), run inside its `aim` container
   * by the worker's own better-sqlite3, for a state no API can reach (a session last slid minutes
   * ago). `params` bind its `?`s in order.
   */
  stackSql(statement: { sql: string; params?: unknown[] }): Promise<StackSqlResult>;
};

/**
 * The e2e stack's compose project: on Jenkins this executor's (R201), which the Jenkinsfile exports
 * as AIM_E2E_ALIAS; otherwise `aim-e2e`, as scripts/preflight-image.mjs and the by-hand commands
 * in task 58a's notes name it.
 */
const composeProject = (): string => process.env.AIM_E2E_ALIAS ?? 'aim-e2e';

// Runs in the container: the statement and its JSON params arrive as arguments, never in the source.
const SQL_SCRIPT = `
const Database = require('/app/worker/node_modules/better-sqlite3');
const [sql, params] = process.argv.slice(1);
const db = new Database('/config/aim.db', { timeout: 5000 });
try {
  const statement = db.prepare(sql);
  const bound = JSON.parse(params);
  const answer = statement.reader
    ? { rows: statement.all(...bound), changes: 0 }
    : { rows: [], changes: statement.run(...bound).changes };
  process.stdout.write(JSON.stringify(answer));
} finally {
  db.close();
}`;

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
    async stackSql({ sql, params = [] }) {
      const exec = ['compose', '-p', composeProject(), 'exec', '-T', 'aim'];
      const { stdout } = await execFileAsync('docker', [...exec, 'node', '-e', SQL_SCRIPT, sql, JSON.stringify(params)]);
      return JSON.parse(stdout) as StackSqlResult;
    },
  };
}
