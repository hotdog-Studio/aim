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

/** Thrown when an operation names something it may not touch (a folder outside the allowed roots). */
export class ForbiddenError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = 'ForbiddenError';
  }
}

/** One rejected field of a request: its dotted path and why. */
export interface FieldError {
  path: string;
  message: string;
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

/** The message of an Error, or the value as text. */
export function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
