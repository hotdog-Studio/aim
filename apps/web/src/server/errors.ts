/** The worker's internal API could not be reached (refused or timed out); `handle` answers 503. */
export class WorkerDownError extends Error {}

/**
 * The database's folder is not there yet: the worker makes it (and the database) at its start, and the web may be asked
 * first at the first start of a fresh install. `handle` answers 503, with nothing logged; the next call asks again.
 */
export class DatabaseNotReadyError extends Error {
  constructor(folder: string) {
    super(`the database's folder does not exist yet (${folder})`);
    this.name = 'DatabaseNotReadyError';
  }
}
