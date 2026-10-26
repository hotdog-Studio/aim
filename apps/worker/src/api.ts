import { timingSafeEqual } from 'node:crypto';
import fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { schemaVersion } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { StateSnapshot } from '@aim/core/events';
import { AppSettingsSchema } from '@aim/core/settings';
import type { Bus } from './bus.ts';
import type { PluginDescription, PluginLoadError, PluginRegistry } from './plugins/registry.ts';
import type { SettingsStore } from './settings-store.ts';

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
  pingMs: number;
}

interface FieldError {
  path: string;
  message: string;
}

const INSTANCE_LISTS = [
  { list: 'exporters', kind: 'exporter' },
  { list: 'transforms', kind: 'transformer' },
  { list: 'notifiers', kind: 'notifier' },
] as const;

/** Constant-time check of the Authorization header against `Bearer <token>`. */
function authorized(header: string | undefined, expected: Buffer): boolean {
  if (header === undefined) return false;
  const got = Buffer.from(header);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** The settings schema first; when that passes, each instance's config against its plugin type. */
function validateSettings(body: unknown, deps: ApiDeps): FieldError[] {
  const parsed = AppSettingsSchema.safeParse(body);
  if (!parsed.success) {
    return parsed.error.issues.map((i) => ({
      path: i.path.map(String).join('.'),
      message: i.message,
    }));
  }
  const errors: FieldError[] = [];
  for (const { list, kind } of INSTANCE_LISTS) {
    parsed.data[list].forEach((instance, i) => {
      const result = deps.validateInstanceConfig(kind, instance.type, instance.config);
      if (result === 'unknown_type') {
        errors.push({
          path: `${list}.${i}.type`,
          message: `Unknown ${kind} type "${instance.type}"`,
        });
        return;
      }
      const prefix = `${list}.${i}.config`;
      for (const e of result) {
        errors.push({ path: e.path ? `${prefix}.${e.path}` : prefix, message: e.message });
      }
    });
  }
  return errors;
}

/** The loopback API the web app talks to. Every route needs the bearer token. */
export function buildApi(deps: ApiDeps): FastifyInstance {
  // forceCloseConnections: close() would otherwise wait on open SSE streams.
  const app = fastify({ logger: false, forceCloseConnections: true });
  const expected = Buffer.from(`Bearer ${deps.token}`);
  // Open SSE streams. The sockets are destroyed by close(), and their close events (and so the
  // handlers) arrive later, so close() releases the streams itself, first.
  const streams = new Set<() => void>();
  app.addHook('preClose', async () => {
    for (const release of [...streams]) release();
  });

  app.addHook('onRequest', async (request, reply) => {
    if (!authorized(request.headers.authorization, expected)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
  });

  app.get('/health', async () => ({ version: deps.version, schema: schemaVersion(deps.db) }));

  app.get('/state', async () => deps.state());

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
    const ping = setInterval(() => write(': ping\n\n'), deps.pingMs);
    const release = () => {
      off();
      clearInterval(ping);
      streams.delete(release);
      if (!res.writableEnded) res.end();
    };
    streams.add(release);
    request.raw.on('close', release);
  });

  app.post('/settings/reload', async (_request, reply) => {
    deps.settings.reload();
    return reply.code(204).send();
  });

  app.post('/settings/validate', async (request) => ({
    errors: validateSettings(request.body, deps),
  }));

  app.get('/plugins', async () => ({ plugins: deps.plugins(), errors: deps.pluginErrors() }));

  return app;
}
