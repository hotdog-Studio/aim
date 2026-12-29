import { timingSafeEqual } from 'node:crypto';
import type { Readable } from 'node:stream';
import fastify from 'fastify';
import type { FastifyInstance, FastifyPluginCallback } from 'fastify';
import { ZodError, z } from 'zod';
import { schemaVersion } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { AimEvent, ImportCommand, LayoutPreviewBody, PluginTestBody, StateSnapshot } from '@aim/core/events';
import { LayoutError } from '@aim/core/layout';
import { isDesktop } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import type { VolumePatch } from '@aim/core/rules';
import { AppSettingsSchema } from '@aim/core/settings';
import { MAX_CHUNK_BYTES, MAX_MANIFEST_BYTES } from '@aim/core/upload';
import type { Bus } from './bus.ts';
import type { ImportCardsInput, WorkerCommands } from './commands.ts';
import { dropRootProblems } from './drop-roots.ts';
import {
  ChunkRangeError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  TooLargeError,
  UnavailableError,
  ValidationError,
  fieldErrors,
  messageOf,
} from './errors.ts';
import type { FieldError } from '@aim/core/util';
import type { StopOptions } from './lifecycle.ts';
import type { PluginDescription, PluginLoadError, PluginRegistry } from './plugins/registry.ts';
import type { SettingsStore } from './settings-store.ts';
import { registerTestHooks } from './test-hooks.ts';
import { missingToolWarnings } from './tool-needs.ts';
import type { ToolLookup } from './tool-needs.ts';
import { forgetTools, leftOutNow, notUnpackedTools, resolveTool, toolsPlatform } from './tools.ts';
import type { TestHookDeps } from './test-hooks.ts';
import { UploadQueuedError } from './uploads/errors.ts';
import type { ChunkRange } from './uploads/types.ts';

export interface ApiDeps {
  token: string;
  version: string;
  db: Db;
  bus: Bus;
  state: () => StateSnapshot;
  settings: SettingsStore;
  plugins: () => PluginDescription[];
  pluginErrors: () => PluginLoadError[];
  validateInstanceConfig: PluginRegistry['validateInstanceConfig'];
  commands: WorkerCommands;
  /** Where a tool is, for the save-time warnings; default `resolveTool` (the tools folder, then PATH). The Windows worker adds its helper. */
  toolLookup?: ToolLookup;
  /** The platform the worker was built for (`WorkerOptions.platform`), which the save-time warnings read the tool needs for; default the tool resolver's own. */
  platform?: Platform;
  /** The environment the worker was built with, which the tools report reads like the lookups do (`AIM_BUNDLED_TOOLS_DIR`). Default `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** What the test hooks act on; they are only routed when `env.AIM_TEST_HOOKS` is '1'. */
  testHooks: TestHookDeps;
  /** `AIM_DROP_DIR`, when set: a folder exporter root may neither lie inside it nor hold it. */
  dropDir?: string;
  /** Worker log lines: route errors that map to no status are written here. */
  log: (line: string) => void;
  pingMs: number;
  /**
   * Starts the worker's shutdown (the one a SIGTERM starts) for `POST /shutdown`; called once the 202 has gone out, and again for each
   * further request, which the stopper ignores unless it is Quit now (`{ now: true }`, from the body `{ "now": true }`). Its answer (false: one
   * was already under way) does not change the response.
   */
  requestStop: (source: string, options?: StopOptions) => unknown;
}

interface IdParams {
  id: string;
}

const INSTANCE_LISTS = [
  { list: 'exporters', kind: 'exporter' },
  { list: 'transforms', kind: 'transformer' },
  { list: 'notifiers', kind: 'notifier' },
  { list: 'sources', kind: 'source' },
] as const;

const wholeNumber = (what: string) => z.string().regex(/^\d+$/, `${what} must be a whole number`).transform(Number);
const JobParamsSchema = z.object({ id: wholeNumber('Job id') });
const UploadParamsSchema = z.object({ job: wholeNumber('Job id') });
const ChunkParamsSchema = UploadParamsSchema.extend({ n: wholeNumber('File number') });
const DirsQuerySchema = z.object({ path: z.string().optional() });
const MissingPathsBodySchema = z.object({
  settings: AppSettingsSchema,
  only: z.array(z.object({ list: z.enum(['exporters', 'transforms', 'notifiers', 'sources']), id: z.string() })).optional(),
});
/** The most a settings file's cards or document may weigh in a request: above Fastify's 1 MiB default, as a document with many cards or instances is. */
const SETTINGS_FILE_BODY_BYTES = 8 * 1024 * 1024;
/** The body `POST /shutdown` may carry: `{ "now": true }` is Quit now. No body is the orderly stop. */
const ShutdownBodySchema = z.object({ now: z.boolean().optional() });

const jobIdOf = (params: unknown): number => JobParamsSchema.parse(params).id;
const uploadJobOf = (params: unknown): number => UploadParamsSchema.parse(params).job;

/** `Content-Range: bytes <start>-<end>/<total>`, the end inclusive (RFC 9110). */
const BYTE_RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/;
const RANGE_REQUIRED = "Content-Range must be 'bytes <start>-<end>/<total>'";

/**
 * A chunk's `Content-Range` as a ChunkRange; undefined when it is missing, is not a byte range of
 * safe integers, or is one RFC 9110 calls invalid (an end before its start, or not below the total).
 */
export function parseContentRange(header: string | undefined): ChunkRange | undefined {
  const match = BYTE_RANGE.exec(header ?? '');
  if (match === null) return undefined;
  const [start, end, total] = match.slice(1).map(Number) as [number, number, number];
  const valid = [start, end, total].every((v) => Number.isSafeInteger(v)) && start <= end && end < total;
  return valid ? { start, end, total } : undefined;
}

/** Constant-time check of the Authorization header against `Bearer <token>`. */
function authorized(header: string | undefined, expected: Buffer): boolean {
  if (header === undefined) return false;
  const got = Buffer.from(header);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/**
 * The settings schema first; when that passes, each instance's config against its plugin type.
 * An instance whose type no plugin provides (a drop-in that failed to load or was removed) passes
 * unchecked while the stored document has it in the same list with that id and type, so it never
 * blocks the save of anything else; a new instance of such a type, or one switched to it, is refused.
 * A source type may check its config against the whole document too (`SourceType.validate`: the
 * drop folder's `dir` against the exporter roots, at `sources.<i>.config.dir`). Then a
 * folder exporter root inside the drop folder, or holding it, is refused at its field
 * (spec: Drop source, Edges).
 */
async function validateSettings(body: unknown, deps: ApiDeps): Promise<FieldError[]> {
  const parsed = AppSettingsSchema.safeParse(body);
  if (!parsed.success) return fieldErrors(parsed.error.issues);
  const stored = deps.settings.get();
  // A type's `validate` hook may be asynchronous: every instance is checked at once, the errors kept in list order.
  const checks = INSTANCE_LISTS.flatMap(({ list, kind }) =>
    parsed.data[list].map(async (instance, i): Promise<FieldError[]> => {
      const result = await deps.validateInstanceConfig(kind, instance.type, instance.config, parsed.data, { enabled: instance.enabled });
      if (result === 'unknown_type') {
        if (stored[list].some((s) => s.id === instance.id && s.type === instance.type)) return [];
        return [{ path: `${list}.${i}.type`, message: `Unknown ${kind} type "${instance.type}"` }];
      }
      const prefix = `${list}.${i}.config`;
      return result.map((e) => ({ path: e.path ? `${prefix}.${e.path}` : prefix, message: e.message }));
    }),
  );
  const errors = (await Promise.all(checks)).flat();
  const overlaps = deps.dropDir === undefined ? [] : dropRootProblems(parsed.data, deps.dropDir);
  return [...errors, ...overlaps.map(({ path, message }) => ({ path, message }))];
}

/** Errors that carry their own status, answered `{ error: message }` and what `detailsOf` adds. */
const STATUS_OF: ReadonlyArray<readonly [new (...args: never[]) => Error, number]> = [
  [ConflictError, 409],
  [NotFoundError, 404],
  [ForbiddenError, 403],
  [UnavailableError, 503],
  [ChunkRangeError, 416],
  [TooLargeError, 413],
];

/** What an upload error adds to its `{ error }`: where the file continues (416), or that its job is still queued (409). */
function detailsOf(e: unknown): Record<string, unknown> {
  if (e instanceof ChunkRangeError) return { offset: e.offset };
  if (e instanceof UploadQueuedError) return { queued: e.queued };
  return {};
}

/** The rejected fields of a request error, or undefined when it is not one. */
function fieldErrorsOf(e: unknown): FieldError[] | undefined {
  if (e instanceof ValidationError) return e.errors;
  if (e instanceof ZodError) return fieldErrors(e.issues);
  if (e instanceof LayoutError) return [{ path: 'layout', message: e.message }];
  return undefined;
}

/**
 * Fastify's own client errors (a body that is not JSON, one too large, an unsupported media type) carry an `FST_ERR_*` code and
 * a 4xx `statusCode`. Anything else with a `statusCode`, a library's error or a thrown object, is not the client's and stays a 500. That
 * includes Fastify's payload-stream error (a body the client broke off mid-way: a 400 with no `FST_ERR_*` code): it cannot be told from
 * a thrown object that borrowed the field, and the client that caused it is gone, so the 500 and its log line are all it costs.
 */
function clientStatusOf(e: unknown): number | undefined {
  const { code, statusCode } = (e ?? {}) as { code?: unknown; statusCode?: unknown };
  const fastify = typeof code === 'string' && code.startsWith('FST_ERR_');
  return fastify && typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500 ? statusCode : undefined;
}

/** The status and body for a route error, or undefined for an unexpected one. */
function replyFor(e: unknown): { status: number; body: Record<string, unknown> } | undefined {
  const status = STATUS_OF.find(([type]) => e instanceof type)?.[1] ?? clientStatusOf(e);
  if (status !== undefined) return { status, body: { error: messageOf(e), ...detailsOf(e) } };
  const errors = fieldErrorsOf(e);
  return errors === undefined ? undefined : { status: 400, body: { errors } };
}

/** The commands the web app forwards; each handler maps the request onto one command and a status. */
function commandRoutes(app: FastifyInstance, commands: WorkerCommands): void {
  app.post<{ Params: IdParams; Body: ImportCommand | undefined }>('/devices/:id/import', async (request, reply) =>
    reply.code(202).send(await commands.import(request.params.id, request.body ?? {})),
  );

  app.post<{ Params: IdParams }>('/devices/:id/unmount', async (request, reply) => {
    await commands.unmount(request.params.id);
    return reply.code(204).send();
  });

  app.post('/jobs/:id/cancel', async (request, reply) => {
    await commands.cancel(jobIdOf(request.params));
    return reply.code(204).send();
  });

  app.post('/jobs/:id/retry', async (request, reply) =>
    reply.code(202).send(await commands.retry(jobIdOf(request.params))),
  );

  app.patch<{ Params: IdParams; Body: VolumePatch }>('/volumes/:id', (request) =>
    commands.patchVolume(request.params.id, request.body),
  );

  // Only a POST: `PATCH` and `DELETE /volumes/:id` take a card's id, and a card is never called `import` by a request for it.
  app.post<{ Body: ImportCardsInput }>('/volumes/import', { bodyLimit: SETTINGS_FILE_BODY_BYTES }, (request) => commands.importCards(request.body));

  app.post('/settings/missing-paths', { bodyLimit: SETTINGS_FILE_BODY_BYTES }, async (request) => {
    const { settings, only } = MissingPathsBodySchema.parse(request.body ?? {});
    return { missing: await commands.missingPaths(settings, only) };
  });

  app.delete<{ Params: IdParams }>('/volumes/:id/history', (request) =>
    commands.forgetHistory(request.params.id),
  );

  app.delete<{ Params: IdParams }>('/volumes/:id', (request) => commands.deleteVolume(request.params.id));

  app.post('/notifications/read', (request) => commands.markNotificationsRead(request.body));

  app.post<{ Body: LayoutPreviewBody }>('/layout/preview', (request) => commands.layoutPreview(request.body));

  app.post<{ Body: PluginTestBody }>('/plugins/test', (request) => commands.pluginTest(request.body));

  app.get('/fs/dirs', (request) => commands.listDirs(DirsQuerySchema.parse(request.query).path));

  app.get('/rclone/remotes', async () => ({ remotes: await commands.rcloneRemotes() }));

  app.post('/thumbs/clear', async (_request, reply) => {
    await commands.clearThumbs();
    return reply.code(204).send();
  });
}

/**
 * `PUT /uploads/:job/files/:n` in a scope of its own, whose one body parser hands over the raw
 * `application/octet-stream` request stream unread; any other type is Fastify's own 415. An unread
 * stream is not held to `bodyLimit`, so the chunk cap is checked on `Content-Range` before a byte
 * is streamed: a 413 then answers at once, where a body cut off mid-stream would reset the socket.
 */
function chunkRoute(commands: WorkerCommands): FastifyPluginCallback {
  return (scope, _opts, done) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('application/octet-stream', (_request, payload, parsed) => parsed(null, payload));
    scope.put<{ Body: Readable }>('/uploads/:job/files/:n', async (request, reply) => {
      const { job, n } = ChunkParamsSchema.parse(request.params);
      const range = parseContentRange(request.headers['content-range']);
      if (range === undefined) return reply.code(400).send({ error: RANGE_REQUIRED });
      if (range.end - range.start + 1 > MAX_CHUNK_BYTES) throw new TooLargeError(`A chunk carries at most ${MAX_CHUNK_BYTES} bytes`);
      // No Content-Type and no body: Fastify runs no parser, so there is no stream to append.
      if (request.body === undefined) return reply.code(415).send({ error: 'Chunks must be sent as application/octet-stream' });
      return reply.send(await commands.uploadChunk(job, n, range, request.body));
    });
    done();
  };
}

/**
 * The browser upload's routes. The two manifest routes read up to MAX_MANIFEST_BYTES, above
 * Fastify's 1 MiB default; a chunk is streamed (`chunkRoute`).
 */
function uploadRoutes(app: FastifyInstance, commands: WorkerCommands): void {
  const manifest = { bodyLimit: MAX_MANIFEST_BYTES };

  app.post('/uploads/check', manifest, (request) => commands.checkUpload(request.body));

  app.post('/uploads', manifest, async (request, reply) => reply.code(202).send(await commands.createUpload(request.body)));

  app.get('/uploads/:job', (request) => commands.uploadOffsets(uploadJobOf(request.params)));

  app.post('/uploads/:job/finish', async (request, reply) => {
    await commands.finishUpload(uploadJobOf(request.params));
    return reply.code(204).send();
  });

  app.register(chunkRoute(commands));
}

/** The loopback API the web app talks to. Every route needs the bearer token. */
export function buildApi(deps: ApiDeps): FastifyInstance {
  // forceCloseConnections: close() would otherwise wait on open SSE streams.
  const app = fastify({ logger: false, forceCloseConnections: true });
  const expected = Buffer.from(`Bearer ${deps.token}`);
  // Open SSE streams. The sockets are destroyed by close(), and their close events (and so the
  // handlers) arrive later, so close() releases the streams itself, first.
  const streams = new Set<() => void>();
  app.addHook('preClose', (done) => {
    // Each release deletes its own entry. Deleting the current entry while iterating a Set is
    // well defined: the iteration goes on with the entries not visited yet.
    for (const release of streams) release();
    done();
  });

  // A hook with a `done` callback: an answered request (401) does not call it, and a throw goes to the error handler as a rejection would.
  app.addHook('onRequest', (request, reply, done) => {
    if (authorized(request.headers.authorization, expected)) done();
    else reply.code(401).send({ error: 'unauthorized' });
  });

  app.setErrorHandler((error, request, reply) => {
    const mapped = replyFor(error);
    if (mapped) return reply.code(mapped.status).send(mapped.body);
    deps.log(`${request.method} ${request.url} failed: ${messageOf(error)}`);
    return reply.code(500).send({ error: 'Internal error' });
  });

  app.setNotFoundHandler((request, reply) =>
    reply.code(404).send({ error: `Route ${request.method} ${request.url} not found` }),
  );

  app.get('/health', () => ({ version: deps.version, schema: schemaVersion(deps.db) }));

  app.get('/state', () => deps.state());

  app.get('/events', (request, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const write = (chunk: string) => {
      if (!res.writableEnded && !res.destroyed) res.write(chunk);
    };
    write(`data: ${JSON.stringify({ type: 'state', state: deps.state() })}\n\n`);
    const off = deps.bus.on((e) => write(`data: ${JSON.stringify(e)}\n\n`));
    // A data event, not a `: ping` comment: a browser's EventSource shows a script no comments, so a comment cannot tell the
    // page that the stream is alive. The page treats three missed pings as a lost stream.
    const ping = setInterval(() => write(`data: ${JSON.stringify({ type: 'ping' } satisfies AimEvent)}\n\n`), deps.pingMs);
    const release = () => {
      off();
      clearInterval(ping);
      streams.delete(release);
      if (!res.writableEnded) res.end();
    };
    streams.add(release);
    request.raw.on('close', release);
  });

  // The stop starts only when the answer has been sent: the shutdown closes this listener.
  app.post('/shutdown', (request, reply) => {
    const { now } = ShutdownBodySchema.parse(request.body ?? {});
    reply.raw.once('close', () => (now === true ? deps.requestStop('POST /shutdown (quit now)', { now: true }) : deps.requestStop('POST /shutdown')));
    return reply.code(202).send({ stopping: true });
  });

  app.post('/settings/reload', (_request, reply) => {
    // A tool installed since the last look is found by the check the reload starts.
    forgetTools();
    deps.settings.reload();
    return reply.code(204).send();
  });

  app.post('/settings/validate', async (request) => ({
    errors: await validateSettings(request.body, deps),
  }));

  // The warnings a save answers: each enabled instance in the document whose tool is not installed. Never an error.
  app.post('/settings/tool-warnings', async (request) => {
    const parsed = AppSettingsSchema.safeParse(request.body);
    const platform = deps.platform ?? toolsPlatform();
    const env = deps.env ?? process.env;
    return { warnings: parsed.success ? await missingToolWarnings(parsed.data, deps.toolLookup ?? resolveTool, platform, notUnpackedTools(env, platform), leftOutNow(), isDesktop(env)) : [] };
  });

  app.get('/plugins', () => ({ plugins: deps.plugins(), errors: deps.pluginErrors() }));

  commandRoutes(app, deps.commands);
  uploadRoutes(app, deps.commands);
  registerTestHooks(app, deps.testHooks);

  return app;
}
