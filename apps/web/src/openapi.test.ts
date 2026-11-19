import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Validator } from '@seriousme/openapi-schema-validator';
import { getTableColumns } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { parseDocument } from 'yaml';
import { exportResults, jobFiles, jobLog, jobs, volumes } from '@aim/core/db';
import { REPO, WEB_DOC, loadYaml, operationsOf, refsOf, resolveRef, sprintVersion } from '@test/helpers/openapi-docs.ts';
import type { Json } from '@test/helpers/openapi-docs.ts';
import { ENUMS, ZOD_SCHEMAS, jsonSchemaOf } from './openapi-zod.ts';

// docs/openapi.yaml is the web app's HTTP API (D23, G-018, Task 175). This test keeps it true: every
// route file and exported method under app/api is in the document and the other way round, the
// request bodies and query parameters are the zod schemas the routes parse with, the row-shaped
// responses name every database column, and docs/api.md lists each operation and no other.

const here = path.dirname(fileURLToPath(import.meta.url));
const API_DIR = path.join(here, 'app', 'api');
const API_MD = path.join(REPO, 'docs', 'api.md');
const README = path.join(REPO, 'README.md');
const METHOD_NAMES = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
/** Operations no session is ever needed for. Logout is the fifth public-ish one: a session is optional. */
const PUBLIC_OPERATIONS = ['POST /api/auth/login', 'POST /api/auth/setup', 'GET /api/health', 'GET /api/desktop/proof'];
const OPTIONAL_SESSION = ['POST /api/auth/logout'];

const text = (file: string): string => readFileSync(file, 'utf8');
const doc = (): Json => loadYaml(WEB_DOC);

/** `app/api/jobs/[id]/files/route.ts` -> `/api/jobs/{id}/files`. */
function routePath(file: string): string {
  const segments = path.relative(API_DIR, path.dirname(file)).split(path.sep);
  return '/api/' + segments.map((s) => s.replace(/^\[(.+)\]$/, '{$1}')).join('/');
}

/** Every file named `route.<ext>` under `dir` (the tests beside them are `route.test.ts`). */
function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return routeFiles(full);
    return /^route\.(?:[cm]?[jt]sx?)$/.test(name) ? [full] : [];
  });
}

/** The names a source file exports (`export const|let|var|function|class X`, `export { A, B }`, `export default`). */
function exportsOf(source: string): string[] {
  const names: string[] = [];
  for (const line of source.split('\n').filter((l) => l.startsWith('export'))) {
    const words = line.replace('{', ' { ').split(' ').filter((w) => w !== '');
    if (words[1] === 'default') names.push('default');
    else if (words[1] !== '{') {
      const [, first, second, third] = words;
      const name = first === 'async' ? third : second;
      const word = name ?? '';
      const end = word.search(/\W/);
      names.push(end < 0 ? word : word.slice(0, end));
    }
  }
  // `export { A, B as C }`, which may span lines.
  for (const block of source.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    names.push(...block[1]!.split(',').map((part) => part.trim().split(/\s+/).at(-1)!).filter((n) => n !== ''));
  }
  return names;
}

/** `METHOD /api/path` for every method a route file exports as `export const METHOD`. */
function routesInCode(): string[] {
  return routeFiles(API_DIR)
    .filter((file) => file.endsWith('route.ts'))
    .flatMap((file) => {
      const methods = [...text(file).matchAll(/^export const (GET|POST|PUT|PATCH|DELETE)\b/gm)].map((m) => m[1]);
      return methods.map((method) => `${method} ${routePath(file)}`);
    })
    .toSorted();
}

const routesInDoc = (d: Json): string[] => operationsOf(d).map((o) => o.key).toSorted();

/** The effective security alternatives of an operation: its own, else the document's. */
const securityOf = (d: Json, op: Json): Array<Record<string, unknown>> => (op.security ?? d.security ?? []) as Array<Record<string, unknown>>;

/** The `METHOD /api/path` cells of docs/api.md's tables. */
const tableRoutes = (md: string): string[] =>
  [...md.matchAll(/^\|\s*`(GET|POST|PUT|PATCH|DELETE) (\/api\/[^`\s]+)`\s*\|/gm)].map((m) => `${m[1]} ${m[2]}`).toSorted();

/** The text inside the ``` fences of a markdown file. */
const fencedBlocks = (md: string): string[] => [...md.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm)].map((m) => m[1]!);

/** A run of 32 or more token characters: what a base64url or hex session cookie, CSRF token, worker token or key looks like. */
const TOKEN_LIKE = /[A-Za-z0-9_-]{32,}/g;

/** Every `example` and `examples` value in the document. */
function examplesOf(node: unknown): unknown[] {
  if (Array.isArray(node)) return node.flatMap(examplesOf);
  if (typeof node !== 'object' || node === null) return [];
  return Object.entries(node).flatMap(([k, v]) => (k === 'example' || k === 'examples' ? [v] : examplesOf(v)));
}

if (process.env.OPENAPI_UPDATE === '1') {
  // Rewrites every zod-derived component in place (comments and the hand-written parts stay).
  const parsed = parseDocument(text(WEB_DOC));
  for (const [name, schema] of Object.entries(ZOD_SCHEMAS)) parsed.setIn(['components', 'schemas', name], parsed.createNode(jsonSchemaOf(schema)));
  for (const [name, values] of Object.entries(ENUMS)) parsed.setIn(['components', 'schemas', name, 'enum'], parsed.createNode([...values]));
  writeFileSync(WEB_DOC, parsed.toString({ lineWidth: 0, flowCollectionPadding: false }));
}

describe('docs/openapi.yaml', () => {
  it('is a valid OpenAPI 3.1 document', async () => {
    const result = await new Validator().validate(doc());
    expect(result.valid, JSON.stringify(result, null, 1)).toBe(true);
  });

  it("carries the sprint's major.minor from the root package.json as info.version (the patch is a git tag)", () => {
    expect(doc().info.version).toBe(sprintVersion());
  });

  it('documents every route file and exported method, and nothing that is gone', () => {
    const inCode = routesInCode();
    const inDoc = routesInDoc(doc());
    expect(inCode.filter((r) => !inDoc.includes(r)), 'in app/api but not in docs/openapi.yaml').toEqual([]);
    expect(inDoc.filter((r) => !inCode.includes(r)), 'in docs/openapi.yaml but not in app/api').toEqual([]);
  });

  it('lets a route file export only `runtime` and its methods as `export const`, so the walk sees them all', () => {
    const odd = routeFiles(API_DIR).flatMap((file) => {
      const rel = path.relative(API_DIR, file);
      if (!file.endsWith('route.ts')) return [`${rel}: a route file must be route.ts`];
      const bad = exportsOf(text(file)).filter((name) => name !== 'runtime' && !new RegExp(`^export const ${name}\\b`, 'm').test(text(file)));
      const other = exportsOf(text(file)).filter((name) => name !== 'runtime' && !METHOD_NAMES.includes(name));
      return [...bad.map((n) => `${rel}: ${n} must be \`export const\``), ...other.map((n) => `${rel}: unexpected export ${n}`)];
    });
    expect(odd).toEqual([]);
  });

  it('sees every shape of export, including a block that spans lines', () => {
    const source = [
      "export const runtime = 'nodejs';",
      'export async function GET() {}',
      'export default 1;',
      'export {',
      '  POST,',
      '  inner as PUT,',
      "} from './x.ts';",
    ].join('\n');
    expect(exportsOf(source).toSorted()).toEqual(['GET', 'POST', 'PUT', 'default', 'runtime']);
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
      const params = [...(item.parameters ?? []), ...(op.parameters ?? [])].map((p: Json) => (p.$ref ? (resolveRef(d, d, p.$ref as string) as Json) : p));
      const declared = new Set(params.filter((p: Json) => p.in === 'path').map((p: Json) => p.name));
      const wanted = [...key.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);
      return wanted.filter((w) => !declared.has(w)).map((w) => `${key}: ${w}`);
    });
    expect(missing).toEqual([]);
  });

  it('resolves every $ref', () => {
    const d = doc();
    expect(refsOf(d).filter((ref) => !ref.startsWith('#/') || resolveRef(d, d, ref) === undefined)).toEqual([]);
  });

  it('asks for the session cookie everywhere but the public operations, and for the CSRF header on every mutation', () => {
    const d = doc();
    const wrong = operationsOf(d).flatMap(({ key, op }) => {
      const alternatives = securityOf(d, op);
      const names = new Set(alternatives.flatMap((req) => Object.keys(req)));
      const optional = alternatives.some((req) => Object.keys(req).length === 0);
      const problems: string[] = [];
      if (PUBLIC_OPERATIONS.includes(key)) {
        if (names.size > 0) problems.push('must need nothing (security: [])');
      } else if (OPTIONAL_SESSION.includes(key)) {
        if (!optional || !names.has('session') || !names.has('csrf')) problems.push('must allow no session, or a session with csrf');
      } else {
        if (optional || !names.has('session')) problems.push('must need the session cookie');
        const mutating = !key.startsWith('GET ');
        if (mutating !== names.has('csrf')) problems.push('csrf exactly on mutations');
      }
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

  it('holds no example that looks like a token, key or password', () => {
    expect(JSON.stringify(examplesOf(doc())).match(TOKEN_LIKE) ?? []).toEqual([]);
  });
});

describe('docs/api.md and the README', () => {
  it('lists every operation of the code in its tables, and no operation that is gone', () => {
    const inMd = tableRoutes(text(API_MD));
    const inCode = routesInCode();
    expect(inCode.filter((r) => !inMd.includes(r)), 'in app/api but not in the tables of docs/api.md').toEqual([]);
    expect(inMd.filter((r) => !inCode.includes(r)), 'in the tables of docs/api.md but not in app/api').toEqual([]);
  });

  it('shows no token, key or password in a code block', () => {
    expect(fencedBlocks(text(API_MD)).flatMap((block) => block.match(TOKEN_LIKE) ?? [])).toEqual([]);
  });

  it('links the reference and both OpenAPI documents from the README', () => {
    const readme = text(README);
    expect(['docs/api.md', 'docs/openapi.yaml', 'docs/openapi-worker.yaml'].filter((f) => !readme.includes(f))).toEqual([]);
  });
});
