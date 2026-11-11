import { BrowserIdSchema, Xxh128Schema } from '@aim/core/upload';
import { z } from 'zod';

/** The one storage key the uploader keeps: this browser's id, its remembered card and the running job. */
const KEY = 'aim.upload';

/** This browser's random id (the card `upload-<id>`) and, once it has uploaded or been told, the card it uploads as. */
export interface BrowserIdentity {
  id: string;
  cardId?: string;
}

/** The running upload (R250): its job and the manifest's `[n, xxh128, size]` of every file to send, to match a re-pick by hash. */
export interface RememberedJob {
  jobId: number;
  files: Array<[n: number, xxh128: string, size: number]>;
}

const RememberedJobSchema = z.object({
  jobId: z.number().int().positive(),
  files: z.array(z.tuple([z.number().int().min(0), Xxh128Schema, z.number().int().min(0)])),
});

// A corrupt card or job never costs the browser its id (and so its card): each part is read on its own.
const StoredSchema = z.object({
  id: BrowserIdSchema,
  cardId: BrowserIdSchema.optional().catch(undefined),
  job: RememberedJobSchema.optional().catch(undefined),
});
type Stored = z.infer<typeof StoredSchema>;

/** The page's localStorage; undefined outside a browser, or where reaching it throws (blocked storage). */
function pageStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function read(storage: Storage | undefined): Stored | undefined {
  try {
    const raw = storage?.getItem(KEY);
    if (raw === null || raw === undefined) return undefined;
    const parsed = StoredSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function write(storage: Storage | undefined, stored: Stored): void {
  try {
    storage?.setItem(KEY, JSON.stringify(stored));
  } catch {
    // Full or blocked: this page keeps what it holds in memory; the next one starts afresh.
  }
}

/** 16 random bytes as 32 lower-case hex. */
function newBrowserId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** What is stored, or a fresh id stored in place of a missing or unreadable value. */
function storedOrFresh(storage: Storage | undefined): Stored {
  const stored = read(storage);
  if (stored !== undefined) return stored;
  const fresh: Stored = { id: newBrowserId() };
  write(storage, fresh);
  return fresh;
}

/**
 * This browser's identity under the `aim.upload` key: every access in try/catch, and a missing or
 * unparsable value is a fresh id (32 hex from crypto.getRandomValues), stored for next time.
 */
export function browserIdentity(storage: Storage | undefined = pageStorage()): BrowserIdentity {
  const { id, cardId } = storedOrFresh(storage);
  return cardId === undefined ? { id } : { id, cardId };
}

/** Remembers the card this browser uploads as (listed first in "Upload as"). */
export function rememberCard(cardId: string, storage: Storage | undefined = pageStorage()): void {
  write(storage, { ...storedOrFresh(storage), cardId });
}

/** Remembers the running upload, so a reloaded page can resume it (R250). */
export function rememberJob(job: RememberedJob, storage: Storage | undefined = pageStorage()): void {
  write(storage, { ...storedOrFresh(storage), job });
}

/** The remembered running upload, if any. */
export function rememberedJob(storage: Storage | undefined = pageStorage()): RememberedJob | undefined {
  return read(storage)?.job;
}

/** Forgets the running upload once it has ended (done, failed or cancelled). */
export function forgetJob(storage: Storage | undefined = pageStorage()): void {
  const stored = read(storage);
  if (stored?.job !== undefined) write(storage, { ...stored, job: undefined }); // JSON leaves the undefined key out
}

/** The panel's Close (D14): a bare flag in the tab's sessionStorage, apart from the identity under `aim.upload`. */
const CLOSED_KEY = 'aim.upload.closed';

/** The page's sessionStorage; undefined outside a browser, or where reaching it throws (blocked storage). */
function sessionPart(): Storage | undefined {
  try {
    return globalThis.sessionStorage;
  } catch {
    return undefined;
  }
}

/** Whether the upload panel was closed in this browser session: false where storage is missing or blocked. */
export function closedForSession(storage: Storage | undefined = sessionPart()): boolean {
  try {
    return storage?.getItem(CLOSED_KEY) === '1';
  } catch {
    return false;
  }
}

/** The panel was closed: it stays closed, and a waiting upload is not reopened by itself, for the rest of the session. */
export function rememberClose(storage: Storage | undefined = sessionPart()): void {
  try {
    storage?.setItem(CLOSED_KEY, '1');
  } catch {
    // Blocked: the close lasts as long as this page does.
  }
}

/** The panel was opened by hand: the next reload may open it by itself again. */
export function forgetClose(storage: Storage | undefined = sessionPart()): void {
  try {
    storage?.removeItem(CLOSED_KEY);
  } catch {
    // Blocked: nothing was stored.
  }
}
