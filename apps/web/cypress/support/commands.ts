// The e2e suite's commands (plan Task 58, R178, R187). They drive the stack over its HTTP API with
// one session: its cookie lives in the browser's cookie jar (cy.request shares it with the page),
// its CSRF token in this module, because `Cypress.env()` is switched off (allowCypressEnv: false).
// The test hooks need both (R153), and a reset deletes every user and session, so `resetAim` logs in
// first and leaves the stack at first run: a spec's beforeEach is `cy.resetAim()`, then, unless it
// tests the first run itself, `cy.setupAndLogin()`.
import type { JobRow } from '@aim/core/db';
import type { JobStatus } from '@aim/core/events';
import type { FolderLayout } from '@aim/core/layout';
import type { AppSettings } from '@aim/core/settings';
import { PASSWORD, USERNAME } from './stack.ts';

/** A job as `GET /api/jobs` lists it (the counters as the jobs table holds them). */
export type JobItem = Omit<JobRow, 'settings_snapshot' | 'status'> & { status: JobStatus };

/** The folder exporter's options besides `root` (apps/worker/src/exporters/folder.ts `FolderConfigSchema`). */
export type FolderOptions = Partial<FolderLayout> & {
  videos_root?: string;
  create_root?: boolean;
  require_mountpoint?: boolean;
  min_free_gb?: number;
  collision?: 'suffix' | 'skip' | 'overwrite';
  verify?: 'off' | 'stream' | 'reread';
  write_manifest?: boolean;
};

export interface WaitForJobOptions {
  /** Only a job with a greater id counts: the one before it in the spec. 0 by default. */
  after?: number;
  /** How long the job has to end, in ms; 60 s by default. */
  timeout?: number;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- Cypress declares its command types in this namespace
  namespace Cypress {
    interface Chainable {
      /**
       * Back to a first start (no user, session, job, card or settings row; R178): log in, then
       * reset, waiting up to 30 s for a worker that is still starting.
       */
      resetAim(): Chainable<void>;
      /** `/api/auth/setup` (a 409 once a user exists is fine), then a login whose session the other commands use. */
      setupAndLogin(username?: string, password?: string): Chainable<void>;
      /** `POST /api/test/<hook>` with the session's CSRF token; it must answer 204. */
      testHook(hook: 'plug' | 'unplug' | 'reset', body?: RequestBody): Chainable<void>;
      /** Copies the fixture card `test/fixtures/cards/<name>` into the fake devices folder. */
      plug(name: string): Chainable<void>;
      /** Removes the fake card `<name>`, as pulling it out would. */
      unplug(name: string): Chainable<void>;
      /** Any request with the session's CSRF token; a non-2xx fails it unless `failOnStatusCode: false`. */
      apiRequest<T = unknown>(
        method: HttpMethod,
        path: string,
        body?: RequestBody,
        options?: Partial<RequestOptions>,
      ): Chainable<Response<T>>;
      /** `PUT path` with the session's CSRF token; a non-2xx fails it. */
      apiPut<T = unknown>(path: string, body: RequestBody): Chainable<Response<T>>;
      /** The stored settings document (`GET /api/settings`), secrets masked. */
      readSettings(): Chainable<AppSettings>;
      /** PUTs the whole settings document; the worker must have reloaded it. */
      saveSettings(settings: AppSettings): Chainable<void>;
      /** Appends an enabled exporter instance with id and name `name`, last in order. */
      addExporter(type: string, name: string, config: Record<string, unknown>): Chainable<void>;
      /** Appends an enabled folder exporter `name` at `root` (a container path under /import). */
      addFolderExporter(name: string, root: string, options?: FolderOptions): Chainable<void>;
      /** The jobs catalogue's first page, newest first. */
      jobs(): Chainable<JobItem[]>;
      /** Polls `/api/jobs` until the newest job after `options.after` has ended; yields it. */
      waitForJob(options?: WaitForJobOptions): Chainable<JobItem>;
    }
  }
}

const SESSION_COOKIE = 'aim_session';
const CSRF_HEADER = 'x-aim-csrf';
const TERMINAL: ReadonlySet<JobStatus> = new Set(['success', 'partial', 'failed', 'cancelled']);
const JOB_POLL_MS = 500;
const JOB_TIMEOUT_MS = 60_000;
/** How long a reset waits for the worker to listen (smoke.mjs gives it as long), and how often it asks. */
const WORKER_START_MS = 30_000;
const WORKER_RETRY_MS = 250;

/** The CSRF token of the session the commands use; none before a login and after a reset. */
let csrf: string | undefined;

function csrfToken(): string {
  if (csrf === undefined) throw new Error('No session: run cy.setupAndLogin() first (cy.resetAim() ends the session)');
  return csrf;
}

Cypress.Commands.add('setupAndLogin', (username = USERNAME, password = PASSWORD) => {
  cy.request({
    method: 'POST',
    url: '/api/auth/setup',
    body: { username, password, confirm: password },
    failOnStatusCode: false,
  })
    .its('status')
    .should('be.oneOf', [201, 409]);
  cy.request<{ csrf?: string }>({
    method: 'POST',
    url: '/api/auth/login',
    body: { username, password },
    failOnStatusCode: false,
  }).then((res) => {
    // A 429 is a lockout some spec left behind: only a reset lifts it (R179).
    expect(res.status, `POST /api/auth/login as ${username}: ${JSON.stringify(res.body)}`).to.eq(200);
    csrf = res.body.csrf;
  });
});

Cypress.Commands.add('testHook', (hook, body) => {
  cy.request({ method: 'POST', url: `/api/test/${hook}`, headers: { [CSRF_HEADER]: csrfToken() }, body })
    .its('status')
    .should('eq', 204);
});

/**
 * The reset hook, asked again every WORKER_RETRY_MS while the web answers 503 (the worker is not
 * listening) and `deadline` has not passed; then it must answer 204.
 */
function resetOnceWorkerListens(deadline: number): void {
  cy.request({
    method: 'POST',
    url: '/api/test/reset',
    headers: { [CSRF_HEADER]: csrfToken() },
    failOnStatusCode: false,
  }).then((res) => {
    if (res.status === 503 && Date.now() < deadline) {
      cy.wait(WORKER_RETRY_MS, { log: false });
      resetOnceWorkerListens(deadline);
      return;
    }
    expect(res.status, `POST /api/test/reset: ${JSON.stringify(res.body)}`).to.eq(204);
  });
}

Cypress.Commands.add('resetAim', () => {
  cy.setupAndLogin();
  // /api/health turns 200 once the worker has migrated the database, a moment before the worker
  // listens; a spec run straight after `up --wait` can get the web's 503 for the hook meanwhile.
  cy.then(() => resetOnceWorkerListens(Date.now() + WORKER_START_MS));
  // The session went with every other one.
  cy.clearCookie(SESSION_COOKIE);
  cy.then(() => {
    csrf = undefined;
  });
});

Cypress.Commands.add('plug', (name) => {
  cy.testHook('plug', { name });
});

Cypress.Commands.add('unplug', (name) => {
  cy.testHook('unplug', { name });
});

Cypress.Commands.add('apiRequest', (method, path, body, options = {}) =>
  cy.request({ method, url: path, body, headers: { [CSRF_HEADER]: csrfToken() }, ...options }),
);

Cypress.Commands.add('apiPut', (path, body) => cy.apiRequest('PUT', path, body));

Cypress.Commands.add('readSettings', () =>
  cy.request<{ settings: AppSettings }>('/api/settings').then((res) => res.body.settings),
);

Cypress.Commands.add('saveSettings', (settings) => {
  cy.apiPut('/api/settings', settings).its('body').should('deep.equal', { ok: true, reloaded: true });
});

Cypress.Commands.add('addExporter', (type, name, config) => {
  cy.readSettings().then((settings) => {
    const instance = { id: name, type, name, enabled: true, order: settings.exporters.length, config };
    cy.saveSettings({ ...settings, exporters: [...settings.exporters, instance] });
  });
});

Cypress.Commands.add('addFolderExporter', (name, root, options = {}) => {
  cy.addExporter('folder', name, { ...options, root });
});

Cypress.Commands.add('jobs', () =>
  cy.request<{ items: JobItem[] }>('/api/jobs').then((res) => res.body.items),
);

/** One look at the catalogue, then another every JOB_POLL_MS until the job has ended or `deadline` passed. */
function pollForJob(after: number, timeout: number, deadline: number): Cypress.Chainable<JobItem> {
  return cy.request<{ items: JobItem[] }>({ url: '/api/jobs', log: false }).then(({ body }) => {
    const [newest] = body.items.filter((j) => j.id > after).toSorted((a, b) => b.id - a.id);
    if (newest !== undefined && TERMINAL.has(newest.status)) return cy.wrap(newest, { log: false });
    if (Date.now() > deadline) {
      const seen = JSON.stringify(newest ?? null);
      throw new Error(`No job after #${after} ended within ${timeout} ms; the newest: ${seen}`);
    }
    cy.wait(JOB_POLL_MS, { log: false });
    return pollForJob(after, timeout, deadline);
  });
}

Cypress.Commands.add('waitForJob', ({ after = 0, timeout = JOB_TIMEOUT_MS } = {}) =>
  pollForJob(after, timeout, Date.now() + timeout),
);
