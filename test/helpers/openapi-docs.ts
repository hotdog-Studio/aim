import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

// Shared by apps/web/src/openapi.test.ts and apps/worker/src/openapi.test.ts (Task 175): where the two
// OpenAPI documents live and the few functions both tests use to walk them.

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const WEB_DOC = path.join(REPO, 'docs', 'openapi.yaml');
export const WORKER_DOC = path.join(REPO, 'docs', 'openapi-worker.yaml');
export const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'patch'] as const;

/** A parsed document, walked by key. */
export type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- a parsed YAML document

export const loadYaml = (file: string): Json => parse(readFileSync(file, 'utf8')) as Json;

/** Every `$ref` string under `node`. */
export function refsOf(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(refsOf);
  if (typeof node !== 'object' || node === null) return [];
  return Object.entries(node).flatMap(([k, v]) => (k === '$ref' && typeof v === 'string' ? [v] : refsOf(v)));
}

/**
 * What a `$ref` points at: `#/a/b` inside `doc`, or `openapi.yaml#/a/b` inside `web` (the worker
 * document refers to the web one). JSON Pointer escapes (`~1`, `~0`) are undone.
 */
export function resolveRef(doc: Json, web: Json, ref: string): unknown {
  const [file = '', pointer = ''] = ref.split('#');
  const target = file === '' ? doc : web;
  return pointer
    .slice(1)
    .split('/')
    .reduce<unknown>((node, part) => (node as Json | undefined)?.[part.replaceAll('~1', '/').replaceAll('~0', '~')], target);
}

/** `METHOD /path` for every operation of a document. */
export function operationKeys(doc: Json): string[] {
  return Object.entries<Json>(doc.paths).flatMap(([url, item]) =>
    HTTP_METHODS.filter((m) => item[m] !== undefined).map((m) => `${m.toUpperCase()} ${url}`),
  );
}

/** Every operation with its path item, keyed `METHOD /path`. */
export function operationsOf(doc: Json): Array<{ key: string; op: Json; item: Json }> {
  return Object.entries<Json>(doc.paths).flatMap(([url, item]) =>
    HTTP_METHODS.filter((m) => item[m] !== undefined).map((m) => ({ key: `${m.toUpperCase()} ${url}`, op: item[m] as Json, item })),
  );
}

/** The `major.minor` of the root package.json: what `info.version` of both documents must equal. */
export function sprintVersion(): string {
  const { version } = JSON.parse(readFileSync(path.join(REPO, 'package.json'), 'utf8')) as { version: string };
  return version.split('.').slice(0, 2).join('.');
}
