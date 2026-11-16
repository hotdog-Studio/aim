import type { FieldError } from '@aim/core/util';

/** Thrown when an operation clashes with current state (a running import, a busy volume). */
export class ConflictError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

/** Thrown when the thing an operation names does not exist. */
export class NotFoundError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

/** Thrown when a service AIM needs is not there to answer (rclone would not start): the message says what the service itself said. */
export class UnavailableError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = 'UnavailableError';
  }
}

/** Thrown when an operation names something it may not touch (a folder outside the allowed roots). */
export class ForbiddenError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = 'ForbiddenError';
  }
}

/**
 * An upload chunk that does not continue its file where it stands (or names another size): the
 * API answers 416 with `offset`, the bytes the file holds, so the browser resends from there.
 */
export class ChunkRangeError extends Error {
  readonly offset: number;

  constructor(offset: number, message = `The file continues at byte ${offset}`) {
    super(message);
    this.name = 'ChunkRangeError';
    this.offset = offset;
  }
}

/** An upload chunk over `MAX_CHUNK_BYTES`, or a body longer than its range: the API answers 413. */
export class TooLargeError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = 'TooLargeError';
  }
}

/** Thrown when a request's fields fail a check beyond their schema; the API answers 400 `{ errors }`. */
export class ValidationError extends Error {
  readonly errors: FieldError[];

  constructor(errors: FieldError[]) {
    super(errors.map((e) => `${e.path}: ${e.message}`).join('; '));
    this.name = 'ValidationError';
    this.errors = errors;
  }
}

/** Schema issues as field errors, each path dotted and put under `prefix` when one is given. */
export function fieldErrors(
  issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>,
  prefix?: string,
): FieldError[] {
  return issues.map((i) => {
    const parts = i.path.map(String);
    return { path: (prefix === undefined ? parts : [prefix, ...parts]).join('.'), message: i.message };
  });
}

/**
 * An instance config its type's schema refused, worded once for every caller (R155): each issue
 * as `path: message`, the path dotted, `config` for the object itself.
 */
export function invalidSettings(issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>): string {
  return `Invalid settings: ${fieldErrors(issues)
    .map((i) => `${i.path || 'config'}: ${i.message}`)
    .join('; ')}`;
}

/** A Node or undici error code such as `ECONNREFUSED` or `UND_ERR_CONNECT_TIMEOUT`. */
const ERROR_CODE = /^[A-Z][A-Z0-9_]*$/;

/**
 * The message of an Error; a thrown string as is, anything else (a plugin throwing `undefined`)
 * `Unknown error`. When the error's cause carries a code, the code follows in brackets,
 * `fetch failed (ECONNREFUSED)`: nothing else of the cause, whose message may name addresses.
 */
export function messageOf(e: unknown): string {
  if (!(e instanceof Error)) return typeof e === 'string' ? e : 'Unknown error';
  const code = (e.cause as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && ERROR_CODE.test(code) ? `${e.message} (${code})` : e.message;
}
