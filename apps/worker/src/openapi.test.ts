import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyServerOptions } from 'fastify';
import { Validator } from '@seriousme/openapi-schema-validator';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';

// docs/openapi-worker.yaml is the worker's loopback API (D23, Task 175). Every route the worker
// registers, with the test hooks on, must be in the document and the other way round. The routes
// are collected from Fastify's own `onRoute` hook while a real worker starts, so a handler added
// anywhere in api.ts or test-hooks.ts is seen without a list to keep.

const registered = vi.hoisted(() => [] as string[]);

vi.mock('fastify', async (importOriginal) => {
  const real = await importOriginal<typeof import('fastify')>();
  const wrapped = ((options?: FastifyServerOptions) => {
    const app = real.default(options);
    app.addHook('onRoute', (route) => {
      const methods: string[] = Array.isArray(route.method) ? route.method : [route.method];
      for (const method of methods) registered.push(`${method} ${route.url}`);
    });
    return app;
  }) as unknown as typeof real.default;
  return { ...real, default: wrapped };
});

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const WORKER_DOC = path.join(repo, 'docs', 'openapi-worker.yaml');
const WEB_DOC = path.join(repo, 'docs', 'openapi.yaml');
const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'patch'];

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- a parsed document, walked by key

const load = (file: string): Json => parse(readFileSync(file, 'utf8')) as Json;

/** `POST /devices/:id/import` -> `POST /devices/{id}/import`. */
const templated = (key: string): string => key.replaceAll(/:(\w+)/g, '{$1}');

function documented(doc: Json): string[] {
  return Object.entries<Json>(doc.paths)
    .flatMap(([url, item]) => HTTP_METHODS.filter((m) => item[m] !== undefined).map((m) => `${m.toUpperCase()} ${url}`))
    .toSorted();
}

/**
 * The validator resolves internal references only: a copy of the document with the web document's schemas
 * beside its own and every `openapi.yaml#/` reference turned into `#/`.
 */
function bundled(doc: Json, web: Json): Json {
  const copy = JSON.parse(JSON.stringify(doc).replaceAll('openapi.yaml#/', '#/')) as Json;
  copy.components.schemas = { ...web.components.schemas, ...copy.components.schemas };
  return copy;
}

function refsOf(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(refsOf);
  if (typeof node !== 'object' || node === null) return [];
  return Object.entries(node).flatMap(([k, v]) => (k === '$ref' && typeof v === 'string' ? [v] : refsOf(v)));
}

function resolve(doc: Json, web: Json, ref: string): unknown {
  const [file, pointer] = ref.split('#') as [string, string];
  const target = file === '' ? doc : web;
  return pointer
    .slice(1)
    .split('/')
    .reduce<unknown>((node, part) => (node as Json | undefined)?.[part], target);
}

let worker: TestWorker | undefined;

afterAll(async () => {
  await worker?.stop();
});

describe('docs/openapi-worker.yaml', () => {
  it('is a valid OpenAPI 3.1 document', async () => {
    const result = await new Validator().validate(bundled(load(WORKER_DOC), load(WEB_DOC)));
    expect(result.valid, JSON.stringify(result, null, 1)).toBe(true);
  });

  it('documents every route the worker registers (test hooks on), and nothing that is gone', async () => {
    worker = await startWorker({ env: { AIM_TEST_HOOKS: '1' } });
    const inCode = [...new Set(registered.filter((r) => !r.startsWith('HEAD ')).map(templated))].toSorted();
    const inDoc = documented(load(WORKER_DOC));
    expect(inCode.filter((r) => !inDoc.includes(r)), 'registered but not in docs/openapi-worker.yaml').toEqual([]);
    expect(inDoc.filter((r) => !inCode.includes(r)), 'in docs/openapi-worker.yaml but not registered').toEqual([]);
  }, 60_000);

  it('gives each operation an id, a summary, a tag and a response, and every operationId once', () => {
    const operations = Object.entries<Json>(load(WORKER_DOC).paths).flatMap(([url, item]) =>
      HTTP_METHODS.filter((m) => item[m] !== undefined).map((m) => ({ key: `${m.toUpperCase()} ${url}`, op: item[m] as Json })),
    );
    const ids = operations.map((o) => o.op.operationId as string | undefined);
    expect(operations.filter((o) => !o.op.summary || !o.op.tags?.length || !Object.keys(o.op.responses ?? {}).length).map((o) => o.key)).toEqual([]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('resolves every $ref, in this file and into docs/openapi.yaml', () => {
    const doc = load(WORKER_DOC);
    const web = load(WEB_DOC);
    const bad = refsOf(doc).filter((ref) => resolve(doc, web, ref) === undefined);
    expect(bad).toEqual([]);
  });

  it('asks for the bearer token on every operation', () => {
    const doc = load(WORKER_DOC);
    const open = Object.entries<Json>(doc.paths).flatMap(([url, item]) =>
      HTTP_METHODS.filter((m) => item[m]?.security !== undefined).map((m) => `${m.toUpperCase()} ${url}`),
    );
    expect(doc.security).toEqual([{ bearer: [] }]);
    expect(open).toEqual([]);
  });
});
