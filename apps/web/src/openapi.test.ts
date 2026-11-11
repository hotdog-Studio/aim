import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Validator } from '@seriousme/openapi-schema-validator';
import { getTableColumns } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { parse, parseDocument } from 'yaml';
import { exportResults, jobFiles, jobLog, jobs, volumes } from '@aim/core/db';
import { ENUMS, ZOD_SCHEMAS, jsonSchemaOf } from './openapi-zod.ts';

// docs/openapi.yaml is the web app's HTTP API (D23, G-018, Task 175). This test keeps it true: every
// route file and exported method under app/api is in the document and the other way round, the
// request bodies and query parameters are the zod schemas the routes parse with, the row-shaped
// responses name every column the database has, and docs/api.md lists each operation.

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const API_DIR = path.join(here, 'app', 'api');
const DOC_FILE = path.join(repo, 'docs', 'openapi.yaml');
const API_MD = path.join(repo, 'docs', 'api.md');
const README = path.join(repo, 'README.md');
const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'patch'] as const;
const PUBLIC_OPERATIONS = ['POST /api/auth/login', 'POST /api/auth/logout', 'POST /api/auth/setup', 'GET /api/health'];

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- a parsed document, walked by key

const text = (file: string): string => readFileSync(file, 'utf8');
const doc = (): Json => parse(text(DOC_FILE)) as Json;

/** `app/api/jobs/[id]/files/route.ts` -> `/api/jobs/{id}/files`. */
function routePath(file: string): string {
  const segments = path.relative(API_DIR, path.dirname(file)).split(path.sep);
  return '/api/' + segments.map((s) => s.replace(/^\[(.+)\]$/, '{$1}')).join('/');
}

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return routeFiles(full);
    return name === 'route.ts' ? [full] : [];
  });
}

/** `METHOD /api/path` for every method a route file exports. */
function routesInCode(): string[] {
  return routeFiles(API_DIR)
    .flatMap((file) => {
      const methods = [...text(file).matchAll(/^export const (GET|POST|PUT|PATCH|DELETE)\b/gm)].map((m) => m[1]);
      return methods.map((method) => `${method} ${routePath(file)}`);
    })
    .toSorted();
}

function operationsOf(d: Json): Array<{ key: string; op: Json; item: Json }> {
  return Object.entries<Json>(d.paths).flatMap(([url, item]) =>
    HTTP_METHODS.filter((m) => item[m] !== undefined).map((m) => ({ key: `${m.toUpperCase()} ${url}`, op: item[m] as Json, item })),
  );
}

const routesInDoc = (d: Json): string[] => operationsOf(d).map((o) => o.key).toSorted();

/** Every `$ref` string in the document. */
function refsOf(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(refsOf);
  if (typeof node !== 'object' || node === null) return [];
  return Object.entries(node).flatMap(([k, v]) => (k === '$ref' && typeof v === 'string' ? [v] : refsOf(v)));
}

function resolve(d: Json, ref: string): unknown {
  return ref
    .slice(2)
    .split('/')
    .reduce<unknown>((node, part) => (node as Json | undefined)?.[part.replaceAll('~1', '/').replaceAll('~0', '~')], d);
}

/** The effective security requirements of an operation: its own, else the document's. */
const securityOf = (d: Json, op: Json): Array<Record<string, unknown>> => (op.security ?? d.security ?? []) as Array<Record<string, unknown>>;

if (process.env.OPENAPI_UPDATE === '1') {
  // Rewrites every zod-derived component in place (comments and the hand-written parts stay).
  const parsed = parseDocument(text(DOC_FILE));
  for (const [name, schema] of Object.entries(ZOD_SCHEMAS)) parsed.setIn(['components', 'schemas', name], parsed.createNode(jsonSchemaOf(schema)));
  for (const [name, values] of Object.entries(ENUMS)) parsed.setIn(['components', 'schemas', name, 'enum'], parsed.createNode([...values]));
  writeFileSync(DOC_FILE, parsed.toString({ lineWidth: 0, flowCollectionPadding: false }));
}

describe('docs/openapi.yaml', () => {
  it('is a valid OpenAPI 3.1 document', async () => {
    const result = await new Validator().validate(doc());
    expect(result.valid, JSON.stringify(result, null, 1)).toBe(true);
  });

  it('documents every route file and exported method, and nothing that is gone', () => {
    const inCode = routesInCode();
    const inDoc = routesInDoc(doc());
    expect(inCode.filter((r) => !inDoc.includes(r)), 'in app/api but not in docs/openapi.yaml').toEqual([]);
    expect(inDoc.filter((r) => !inCode.includes(r)), 'in docs/openapi.yaml but not in app/api').toEqual([]);
  });

  it('gives each operation an id, a summary, a tag and a response, and every operationId once', () => {
    const operations = operationsOf(doc());
    const ids = operations.map((o) => o.op.operationId as string | undefined);
    expect(operations.filter((o) => !o.op.summary || !o.op.tags?.length || !Object.keys(o.op.responses ?? {}).length).map((o) => o.key)).toEqual([]);
    expect(ids.filter((id) => !id)).toEqual([]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('declares each {name} of a path as a path parameter', () => {
    const d = doc();
    const missing = operationsOf(d).flatMap(({ key, op, item }) => {
      const params = [...(item.parameters ?? []), ...(op.parameters ?? [])].map((p: Json) => (p.$ref ? (resolve(d, p.$ref as string) as Json) : p));
      const declared = new Set(params.filter((p: Json) => p.in === 'path').map((p: Json) => p.name));
      const wanted = [...key.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);
      return wanted.filter((w) => !declared.has(w)).map((w) => `${key}: ${w}`);
    });
    expect(missing).toEqual([]);
  });

  it('resolves every $ref', () => {
    const d = doc();
    expect(refsOf(d).filter((ref) => !ref.startsWith('#/') || resolve(d, ref) === undefined)).toEqual([]);
  });

  it('asks for the session cookie everywhere but the four public operations, and for the CSRF header on every mutation', () => {
    const d = doc();
    const wrong = operationsOf(d).flatMap(({ key, op }) => {
      const required = new Set(securityOf(d, op).flatMap((req) => Object.keys(req)));
      const isPublic = PUBLIC_OPERATIONS.includes(key);
      const mutating = !key.startsWith('GET ');
      const problems: string[] = [];
      if (isPublic === required.has('session')) problems.push('session');
      if (!isPublic && mutating !== required.has('csrf')) problems.push('csrf');
      return problems.map((p) => `${key}: ${p}`);
    });
    expect(wrong).toEqual([]);
  });

  it('carries the zod schemas the routes parse with (OPENAPI_UPDATE=1 rewrites them)', () => {
    const schemas = doc().components.schemas as Json;
    for (const [name, schema] of Object.entries(ZOD_SCHEMAS)) {
      expect(schemas[name], name).toEqual(jsonSchemaOf(schema));
    }
  });

  it('lists as query parameters exactly the properties of the query schema, each with that property as its schema', () => {
    const d = doc();
    const queries: Array<[string, string]> = [
      ['GET /api/jobs', 'JobsQuery'],
      ['GET /api/jobs/{id}/files', 'JobFilesQuery'],
      ['GET /api/notifications', 'NotificationsQuery'],
    ];
    for (const [key, component] of queries) {
      const [method, url] = key.split(' ') as [string, string];
      const query = (d.paths[url][method.toLowerCase()].parameters as Json[]).filter((p) => p.in === 'query');
      const properties = Object.keys(d.components.schemas[component].properties as Json);
      expect(query.map((p) => p.name).toSorted(), key).toEqual(properties.toSorted());
      for (const p of query) {
        expect(p.schema, `${key} ${p.name}`).toEqual({ $ref: `#/components/schemas/${component}/properties/${p.name}` });
        expect(p.required ?? false, `${key} ${p.name}`).toBe(false);
      }
    }
  });

  it('names every database column in the schemas that mirror a row (and leaves out the two the web never sends)', () => {
    const schemas = doc().components.schemas as Json;
    const rows: Array<[string, Record<string, unknown>, string[]]> = [
      ['JobCore', getTableColumns(jobs), ['settings_snapshot']],
      ['JobFile', getTableColumns(jobFiles), []],
      ['ExportResult', getTableColumns(exportResults), ['destination']],
      ['Volume', getTableColumns(volumes), []],
      ['JobLogEntry', getTableColumns(jobLog), []],
    ];
    for (const [name, columns, left] of rows) {
      const wanted = Object.keys(columns).filter((c) => !left.includes(c));
      const have = Object.keys(schemas[name].properties as Json);
      expect(wanted.filter((c) => !have.includes(c)), `${name} lacks`).toEqual([]);
      expect(have.filter((c) => left.includes(c)), `${name} must not carry`).toEqual([]);
    }
  });

  it('keeps the enumerations the code keeps', () => {
    const schemas = doc().components.schemas as Json;
    for (const [name, values] of Object.entries(ENUMS)) expect(schemas[name].enum, name).toEqual([...values]);
  });

  it('shows no token, password or session value in an example', () => {
    const examples = JSON.stringify(refsFreeExamples(doc()));
    expect(examples.match(/[A-Za-z0-9_-]{32,}/g) ?? []).toEqual([]);
  });
});

/** Every `example` and `examples` value in the document. */
function refsFreeExamples(node: unknown): unknown[] {
  if (Array.isArray(node)) return node.flatMap(refsFreeExamples);
  if (typeof node !== 'object' || node === null) return [];
  return Object.entries(node).flatMap(([k, v]) => (k === 'example' || k === 'examples' ? [v] : refsFreeExamples(v)));
}

describe('docs/api.md and the README', () => {
  it('lists every operation of the document in its table', () => {
    const md = text(API_MD);
    expect(routesInCode().filter((r) => !md.includes(`\`${r}\``))).toEqual([]);
  });

  it('links the reference and both OpenAPI documents from the README', () => {
    const readme = text(README);
    expect(['docs/api.md', 'docs/openapi.yaml', 'docs/openapi-worker.yaml'].filter((f) => !readme.includes(f))).toEqual([]);
  });
});
