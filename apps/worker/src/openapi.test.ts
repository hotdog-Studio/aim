import type { FastifyServerOptions } from 'fastify';
import { Validator } from '@seriousme/openapi-schema-validator';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { WEB_DOC, WORKER_DOC, loadYaml, operationKeys, operationsOf, refsOf, resolveRef, sprintVersion } from '../../../test/helpers/openapi-docs.ts';
import type { Json } from '../../../test/helpers/openapi-docs.ts';
import { startWorker } from '../test/harness.ts';
import type { TestWorker } from '../test/harness.ts';
import { SeedBodySchema } from './test-seed.ts';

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

/** `POST /devices/:id/import` -> `POST /devices/{id}/import`. */
const templated = (key: string): string => key.replaceAll(/:(\w+)/g, '{$1}');

/**
 * The validator resolves internal references only: a copy of the document with the web document's schemas
 * beside its own and every `openapi.yaml#/` reference turned into `#/`.
 */
function bundled(doc: Json, web: Json): Json {
  const copy = JSON.parse(JSON.stringify(doc).replaceAll('openapi.yaml#/', '#/')) as Json;
  copy.components.schemas = { ...web.components.schemas, ...copy.components.schemas };
  return copy;
}

let worker: TestWorker | undefined;

/** The bounds zod puts on every integer that has none of its own (the safe-integer range); the hand-written copy leaves them out. */
const SAFE = Number.MAX_SAFE_INTEGER;

/**
 * A JSON Schema with what the hand-written `TestSeedBody` deliberately differs in taken out of both sides: prose (`description`), the
 * regular expression zod writes for `z.iso.datetime()` (the document says `format: date-time`), the safe-integer bounds, and `$ref`s,
 * which are replaced by the component they name (the document points the notification event at `NotifyEvent`; zod inlines the enum).
 */
function normalised(node: unknown, web: Json): unknown {
  if (Array.isArray(node)) return node.map((item) => normalised(item, web));
  if (typeof node !== 'object' || node === null) return node;
  const entries = Object.entries(node as Json);
  const ref = entries.find(([key]) => key === '$ref')?.[1];
  const base = typeof ref === 'string' ? (resolveRef(web, web, ref) as Json) : {};
  const merged: Json = { ...base, ...Object.fromEntries(entries.filter(([key]) => key !== '$ref')) };
  return Object.fromEntries(
    Object.entries(merged)
      .filter(([key, value]) => key !== 'description' && key !== 'pattern' && !((key === 'minimum' && value === -SAFE) || (key === 'maximum' && value === SAFE)))
      .map(([key, value]) => [key, normalised(value, web)]),
  );
}

afterAll(async () => {
  await worker?.stop();
});

describe('docs/openapi-worker.yaml', () => {
  it('is a valid OpenAPI 3.1 document', async () => {
    const result = await new Validator().validate(bundled(loadYaml(WORKER_DOC), loadYaml(WEB_DOC)));
    expect(result.valid, JSON.stringify(result, null, 1)).toBe(true);
  });

  it('documents every route the worker registers (test hooks on), and nothing that is gone', async () => {
    worker = await startWorker({ env: { AIM_TEST_HOOKS: '1' } });
    const inCode = [...new Set(registered.filter((r) => !r.startsWith('HEAD ')).map(templated))].toSorted();
    const inDoc = operationKeys(loadYaml(WORKER_DOC)).toSorted();
    expect(inCode.filter((r) => !inDoc.includes(r)), 'registered but not in docs/openapi-worker.yaml').toEqual([]);
    expect(inDoc.filter((r) => !inCode.includes(r)), 'in docs/openapi-worker.yaml but not registered').toEqual([]);
  }, 60_000);

  it("carries the sprint's major.minor from the root package.json as info.version", () => {
    expect(loadYaml(WORKER_DOC).info.version).toBe(sprintVersion());
  });

  it('gives each operation an id, a summary, a tag and a response, and every operationId once', () => {
    const operations = operationsOf(loadYaml(WORKER_DOC));
    const ids = operations.map((o) => o.op.operationId as string | undefined);
    expect(operations.filter((o) => !o.op.summary || !o.op.tags?.length || !Object.keys(o.op.responses ?? {}).length).map((o) => o.key)).toEqual([]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('resolves every $ref, in this file and into docs/openapi.yaml', () => {
    const doc = loadYaml(WORKER_DOC);
    const web = loadYaml(WEB_DOC);
    const bad = refsOf(doc).filter((ref) => resolveRef(doc, web, ref) === undefined);
    expect(bad).toEqual([]);
  });

  it('asks for the bearer token on every operation', () => {
    const doc = loadYaml(WORKER_DOC);
    const open = operationsOf(doc).filter((o) => o.op.security !== undefined).map((o) => o.key);
    expect(doc.security).toEqual([{ bearer: [] }]);
    expect(open).toEqual([]);
  });

  // TestSeedBody is written by hand in docs/openapi.yaml (the web does not import the worker, so its generator cannot reach SeedBodySchema). This
  // keeps the copy equal to the schema in everything a JSON Schema can say: the properties, their types, enums, bounds, defaults and required
  // lists. The limits SeedBodySchema's superRefine adds cannot be expressed in the schema and are not compared: at most 2000 jobs, 1000
  // notifications and 20,000 file rows (jobs times files) in one seed, a `partial` job needs 2 files or more, and the oldest row must be no more
  // than 90 days before the worker's clock. The document's description says them in prose.
  it('has a TestSeedBody in docs/openapi.yaml equal to the SeedBodySchema the worker parses with', () => {
    const web = loadYaml(WEB_DOC);
    // The `$schema` marker is dropped as `jsonSchemaOf` does.
    const schema = Object.fromEntries(Object.entries(z.toJSONSchema(SeedBodySchema, { io: 'input', unrepresentable: 'any' })).filter(([key]) => key !== '$schema'));
    expect(normalised(web.components.schemas.TestSeedBody, web)).toEqual(normalised(schema, web));
  });
});
