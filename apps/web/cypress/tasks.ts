// The e2e suite's node side: the `cy.task` handlers cypress.config.ts registers (R182). A path a
// spec passes is relative to the REPO root, where the e2e stack's binds live (`e2e/import/<root>`
// is the container's `/import/<root>`), and must stay under `e2e/`. There is no rm or chmod: on
// Jenkins what the stack wrote is root-owned, out of the agent user's reach. Waiting for the stack
// happens here too (R207): a bounded poll sends the browser session's cookie to the stack's base URL
// from Node, so no spec or command waits a fixed time in the browser.
import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { JobRow } from '@aim/core/db';
import type { HealthView, JobStatus } from '@aim/core/events';
import { REQUEST_TIMEOUT_MS } from './support/stack.ts';

const isNotFound = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === 'ENOENT';
const execFileAsync = promisify(execFile);

/** A job as `GET /api/jobs` lists it (the counters as the jobs table holds them). */
export type JobItem = Omit<JobRow, 'settings_snapshot' | 'status'> & { status: JobStatus };

/** How the worker's last delivery for one notifier went (`/api/state` `health.notifiers`, R117). */
export type NotifierDelivery = HealthView['notifiers'][string];

/** What `stackSql` answers: the rows of a query, or how many rows a change touched. */
export interface StackSqlResult {
  rows: unknown[];
  changes: number;
}

/** The browser session, as a request from the node side carries it. */
export interface StackSession {
  /** `aim_session=<token>`. */
  cookie: string;
  /** The session's CSRF token, for a POST. */
  csrf?: string;
}

/** A stack response: its status, and its body as JSON (as text when it is not JSON). */
export interface StackAnswer {
  status: number;
  body: unknown;
}

/** A bounded wait: ask every `intervalMs` until the answer is in, for at most `timeoutMs`. */
export interface Polling {
  session: StackSession;
  intervalMs: number;
  timeoutMs: number;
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
  /**
   * `POST /api/test/reset`, asked again while the web answers 503 (its worker not listening yet):
   * the first other answer; past `timeoutMs` an error with the last 503's body.
   */
  resetStack(poll: Polling): Promise<StackAnswer>;
  /** The newest job after `after` once it has ended; past `timeoutMs` an error naming the newest seen. */
  waitForJob(poll: Polling & { after: number }): Promise<JobItem>;
  /** Notifier `id`'s last delivery once the worker has one; past `timeoutMs` an error with the notifiers seen. */
  lastDelivery(poll: Polling & { id: string }): Promise<NotifierDelivery>;
};

const TERMINAL: ReadonlySet<JobStatus> = new Set(['success', 'partial', 'failed', 'cancelled']);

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

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text; // an empty 204, or a page
  }
}

/** One look at the stack, a value once what is waited for has come (`seen` says what was there). */
type Look<T> = () => Promise<{ value?: T; seen: string }>;

/**
 * `look` until it has a value, again every `intervalMs`; once `deadline` has passed, `failure` of
 * its last `seen` is the error. Recursive, not a loop of awaits (S9382).
 */
async function pollUntil<T>(look: Look<T>, intervalMs: number, deadline: number, failure: (seen: string) => string): Promise<T> {
  const { value, seen } = await look();
  if (value !== undefined) return value;
  if (Date.now() > deadline) throw new Error(failure(seen));
  await delay(intervalMs);
  return pollUntil(look, intervalMs, deadline, failure);
}

export function e2eTasks(repoRoot: string, baseUrl: string): E2eTasks {
  const e2eDir = path.join(repoRoot, 'e2e');
  const resolve = (p: string): string => {
    const abs = path.resolve(repoRoot, p);
    const rel = path.relative(e2eDir, abs);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error(`cy.task paths stay under e2e/ (relative to the repo root): ${p}`);
    }
    return abs;
  };

  async function ask(method: 'GET' | 'POST', route: string, { cookie, csrf }: StackSession): Promise<StackAnswer> {
    const res = await fetch(new URL(route, baseUrl), {
      method,
      headers: csrf === undefined ? { cookie } : { cookie, 'x-aim-csrf': csrf },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return { status: res.status, body: parseBody(await res.text()) };
  }

  /** `GET route`'s JSON body; anything but a 200 is an error naming the answer. */
  async function getJson<T>(route: string, session: StackSession): Promise<T> {
    const { status, body } = await ask('GET', route, session);
    if (status !== 200) throw new Error(`GET ${route} answered ${status}: ${JSON.stringify(body)}`);
    return body as T;
  }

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
    async resetStack({ session, intervalMs, timeoutMs }) {
      const look: Look<StackAnswer> = async () => {
        const answer = await ask('POST', '/api/test/reset', session);
        return { value: answer.status === 503 ? undefined : answer, seen: JSON.stringify(answer.body) };
      };
      const failure = (seen: string) => `POST /api/test/reset: ${seen}: still 503 after ${timeoutMs} ms`;
      return pollUntil(look, intervalMs, Date.now() + timeoutMs, failure);
    },
    async waitForJob({ session, intervalMs, timeoutMs, after }) {
      const look: Look<JobItem> = async () => {
        const { items } = await getJson<{ items: JobItem[] }>('/api/jobs', session);
        const [newest] = items.filter((j) => j.id > after).toSorted((a, b) => b.id - a.id);
        const ended = newest !== undefined && TERMINAL.has(newest.status);
        return { value: ended ? newest : undefined, seen: JSON.stringify(newest ?? null) };
      };
      const failure = (seen: string) => `No job after #${after} ended within ${timeoutMs} ms; the newest: ${seen}`;
      return pollUntil(look, intervalMs, Date.now() + timeoutMs, failure);
    },
    async lastDelivery({ session, intervalMs, timeoutMs, id }) {
      const look: Look<NotifierDelivery> = async () => {
        const { health } = await getJson<{ health: HealthView }>('/api/state', session);
        return { value: health.notifiers[id], seen: JSON.stringify(health.notifiers) };
      };
      const failure = (seen: string) => `No delivery result for ${id} within ${timeoutMs} ms; the notifiers: ${seen}`;
      return pollUntil(look, intervalMs, Date.now() + timeoutMs, failure);
    },
  };
}
