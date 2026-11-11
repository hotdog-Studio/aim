// The e2e suite's commands (plan Task 58, R178, R187). They drive the stack over its HTTP API with
// one session: its cookie lives in the browser's cookie jar (cy.request shares it with the page),
// its CSRF token in this module, because `Cypress.env()` is switched off (allowCypressEnv: false).
// The test hooks need both (R153), and a reset deletes every user and session, so `resetAim` logs in
// first and leaves the stack at first run: a spec's beforeEach is `cy.resetAim()`, then, unless it
// tests the first run itself, `cy.setupAndLogin()`. Waiting for the stack is a node-side poll
// (cypress/tasks.ts, R207): the browser never waits a fixed time.
import type { FolderLayout } from '@aim/core/layout';
import type { AppSettings } from '@aim/core/settings';
import type { CameraPlug, DropCard, DropFile, JobItem, StackAnswer, StackSession } from '../tasks.ts';
import { PASSWORD, USERNAME, csrfHeaders, taskTimeout } from './stack.ts';

export type { JobItem } from '../tasks.ts';

/** The folder exporter's options besides `root` (apps/worker/src/exporters/folder.ts `FolderConfigSchema`). */
export type FolderOptions = Partial<FolderLayout> & {
  videos_root?: string;
  audio_root?: string;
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
       * Back to a first start (no user, session, job, card or settings row; R178): the drop folder
       * emptied (R291) and the fake camera pulled out, then log in and reset, waiting up to 30 s for a worker that is still starting.
       */
      resetAim(): Chainable<void>;
      /** `/api/auth/setup` (a 409 once a user exists is fine), then a login whose session the other commands use. */
      setupAndLogin(username?: string, password?: string): Chainable<void>;
      /** That session as a node-side task sends it to the stack: its cookie and CSRF token. */
      stackSession(): Chainable<StackSession>;
      /** `POST /api/test/<hook>` with the session's CSRF token; it must answer 204. */
      testHook(hook: 'plug' | 'unplug' | 'reset', body?: RequestBody): Chainable<void>;
      /** Copies the fixture card `test/fixtures/cards/<name>` into the fake devices folder. */
      plug(name: string): Chainable<void>;
      /** Removes the fake card `<name>`, as pulling it out would. */
      unplug(name: string): Chainable<void>;
      /**
       * Plugs the fake camera in (D27): fixture cards copied into its store, then its row appears after the
       * worker's next poll. Needs the e2e stack's fake gphoto2; `cy.resetAim()` pulls it out again.
       */
      plugCamera(camera: CameraPlug): Chainable<void>;
      /** Pulls the fake camera out, as unplugging the cable would. */
      unplugCamera(): Chainable<void>;
      /** Another program holds the fake camera (`true`), or lets go of it (`false`). */
      busyCamera(busy: boolean): Chainable<void>;
      /**
       * Yields how many times the worker has asked the fake camera for its `--summary` since it was plugged, once
       * that is at least `atLeast` (0: yields the count now). A node-side poll, so a spec that must know a poll
       * has run waits for it, not for a time.
       */
      cameraSummaries(atLeast: number): Chainable<number>;
      /**
       * Copies the fixture card `test/fixtures/cards/<name>` into the stack's drop folder as
       * `<folder>` (`e2e/drop/<folder>`, its `/drop/<folder>`) in one rename, the mtimes kept.
       */
      dropCard(card: DropCard): Chainable<void>;
      /** Copies one file of a fixture card into the drop folder's `folder` ('' is its top level). */
      dropFile(file: DropFile): Chainable<void>;
      /** Removes the drop folder's `folder`, as deleting it on the sending side would. */
      dropRemove(target: { folder: string }): Chainable<void>;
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
      /**
       * Picks `files` in the open upload panel's "Choose photos…" input (the one with `multiple`;
       * hidden behind its button, so forced), as the browser's file dialog would hand them over.
       */
      uploadFiles(files: readonly FileReferenceObject[]): Chainable<JQuery<HTMLElement>>;
      /**
       * Holds the uploader's chunks (`PUT /api/uploads/<job>/files/<n>`), so it sends no byte until
       * `cy.releaseUpload()`: a few small files otherwise arrive within a frame of the job starting to
       * receive, and its row would never be seen `receiving`. The offsets (`GET /api/uploads/<job>`) are
       * answered: the engine reads `queued` until that answer, so holding it would keep the panel itself
       * queued while the job's row already receives. Cypress fails a held request after `defaultCommandTimeout`
       * (10 s) and the browser abandons a chunk after 30 s, so a hold is for the few seconds of a few checks.
       */
      holdUpload(): Chainable<void>;
      /** Lets the upload `cy.holdUpload()` held go on. */
      releaseUpload(): Chainable<void>;
    }
  }
}

const SESSION_COOKIE = 'aim_session';
const JOB_POLL_MS = 500;
const JOB_TIMEOUT_MS = 60_000;
/** How long a reset waits for the worker to listen (smoke.mjs gives it as long), and how often it asks. */
const WORKER_START_MS = 30_000;
const WORKER_RETRY_MS = 250;
/** How long the worker has to ask the fake camera again (its poll is 3 s), and how often a spec looks. */
const CAMERA_ASKED_MS = 30_000;
const CAMERA_LOOK_MS = 250;

/** The uploader's chunks: `PUT /api/uploads/<job>/files/<n>`, which it sends once its job receives. */
const UPLOAD_CHUNKS = /\/api\/uploads\/\d+\/files\/\d+$/;

/** The CSRF token of the session the commands use; none before a login and after a reset. */
let csrf: string | undefined;
/** Lets the upload `cy.holdUpload()` held go on; none before it is first called. */
let releaseHeld: (() => void) | undefined;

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

Cypress.Commands.add('stackSession', () =>
  cy.getCookie(SESSION_COOKIE, { log: false }).then((cookie): StackSession => {
    if (cookie === null) throw new Error('No session: run cy.setupAndLogin() first (cy.resetAim() ends the session)');
    return { cookie: `${SESSION_COOKIE}=${cookie.value}`, csrf: csrfToken() };
  }),
);

Cypress.Commands.add('testHook', (hook, body) => {
  cy.request({ method: 'POST', url: `/api/test/${hook}`, headers: csrfHeaders(csrfToken()), body })
    .its('status')
    .should('eq', 204);
});

Cypress.Commands.add('resetAim', () => {
  // What a spec dropped into the stack's /drop (or the worker moved there, root-owned) would import again after every later reset
  // (whose rows hold no fingerprint any more), so it goes first; the reset's walk then sees the
  // folder empty (R291, R305).
  cy.task('dropClear', undefined, { log: false });
  // A camera a failed spec left plugged would show as a device in every later one.
  cy.task('cameraUnplug', undefined, { log: false });
  cy.setupAndLogin();
  // /api/health turns 200 once the worker has migrated the database, a moment before the worker
  // listens; a spec run straight after `up --wait` can get the web's 503 for the hook meanwhile,
  // so the hook is asked again every WORKER_RETRY_MS for up to WORKER_START_MS; then it must be 204.
  cy.stackSession()
    .then((session) => {
      const poll = { session, intervalMs: WORKER_RETRY_MS, timeoutMs: WORKER_START_MS };
      return cy.task<StackAnswer>('resetStack', poll, { log: false, timeout: taskTimeout(WORKER_START_MS) });
    })
    .then(({ status, body }) => {
      expect(status, `POST /api/test/reset: ${JSON.stringify(body)}`).to.eq(204);
    });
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

Cypress.Commands.add('plugCamera', (camera) => {
  cy.task('cameraPlug', camera);
});

Cypress.Commands.add('unplugCamera', () => {
  cy.task('cameraUnplug');
});

Cypress.Commands.add('busyCamera', (busy) => {
  cy.task('cameraBusy', busy);
});

Cypress.Commands.add('cameraSummaries', (atLeast) => {
  const poll = { atLeast, intervalMs: CAMERA_LOOK_MS, timeoutMs: CAMERA_ASKED_MS };
  return cy.task<number>('cameraSummaries', poll, { log: false, timeout: taskTimeout(CAMERA_ASKED_MS) });
});

Cypress.Commands.add('dropCard', (card) => {
  cy.task('dropCard', card);
});

Cypress.Commands.add('dropFile', (file) => {
  cy.task('dropFile', file);
});

Cypress.Commands.add('dropRemove', (target) => {
  cy.task('dropRemove', target);
});

Cypress.Commands.add('apiRequest', (method, path, body, options = {}) =>
  cy.request({ method, url: path, body, ...options, headers: csrfHeaders(csrfToken(), options.headers) }),
);

Cypress.Commands.add('apiPut', (path, body) => cy.apiRequest('PUT', path, body));

Cypress.Commands.add('readSettings', () =>
  cy.request<{ settings: AppSettings }>('/api/settings').then((res) => res.body.settings),
);

Cypress.Commands.add('saveSettings', (settings) => {
  cy.apiPut('/api/settings', settings).its('body').should('deep.include', { ok: true, reloaded: true });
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

Cypress.Commands.add('uploadFiles', (files) => cy.get('input[type=file][multiple]').selectFile([...files], { force: true }));

Cypress.Commands.add('holdUpload', () => {
  const held = new Promise<void>((resolve) => {
    releaseHeld = resolve;
  });
  // A route handler's promise is awaited before the request goes on to the stack.
  cy.intercept('PUT', UPLOAD_CHUNKS, () => held);
});

Cypress.Commands.add('releaseUpload', () => {
  releaseHeld?.();
});

// The catalogue looked at every JOB_POLL_MS until the job has ended or `timeout` passed.
Cypress.Commands.add('waitForJob', ({ after = 0, timeout = JOB_TIMEOUT_MS } = {}) =>
  cy.stackSession().then((session) => {
    const poll = { session, intervalMs: JOB_POLL_MS, timeoutMs: timeout, after };
    return cy.task<JobItem>('waitForJob', poll, { log: false, timeout: taskTimeout(timeout) });
  }),
);
