import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserIdentity, forgetJob, rememberCard, rememberJob, rememberedJob } from './browser.ts';
import type { RememberedJob } from './browser.ts';

const KEY = 'aim.upload';
const HEX32 = /^[0-9a-f]{32}$/;

/** A Storage held in a Map, as a browser's localStorage behaves. */
function memoryStorage(initial: Record<string, string> = {}): Storage {
  const items = new Map(Object.entries(initial));
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (i) => [...items.keys()][i] ?? null,
    removeItem: (key) => {
      items.delete(key);
    },
    setItem: (key, value) => {
      items.set(key, String(value));
    },
  };
}

/** A Storage whose every access throws, as a blocked or private-mode one can. */
const blocked = (): Storage =>
  ({
    getItem: () => {
      throw new Error('SecurityError');
    },
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
    removeItem: () => {
      throw new Error('SecurityError');
    },
  }) as unknown as Storage;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('browserIdentity', () => {
  it('makes a 32-hex id in a fresh storage and keeps it', () => {
    const storage = memoryStorage();
    const first = browserIdentity(storage);
    expect(first.id).toMatch(HEX32);
    expect(first.cardId).toBeUndefined();
    expect(browserIdentity(storage)).toEqual(first);
    expect(JSON.parse(storage.getItem(KEY)!)).toEqual({ id: first.id });
  });

  it('replaces a corrupt value with a fresh id', () => {
    for (const corrupt of ['{not json', '"text"', '{"id":"XYZ"}', '[]', 'null']) {
      const storage = memoryStorage({ [KEY]: corrupt });
      const { id } = browserIdentity(storage);
      expect(id).toMatch(HEX32);
      expect(JSON.parse(storage.getItem(KEY)!)).toEqual({ id });
    }
  });

  it('keeps the id when only the card or the job is corrupt', () => {
    const id = 'a'.repeat(32);
    const storage = memoryStorage({ [KEY]: JSON.stringify({ id, cardId: 'nope', job: { jobId: 'x' } }) });
    expect(browserIdentity(storage)).toEqual({ id });
    expect(rememberedJob(storage)).toBeUndefined();
  });

  it('still answers an id when the storage throws or is missing', () => {
    expect(browserIdentity(blocked()).id).toMatch(HEX32);
    expect(browserIdentity(undefined).id).toMatch(HEX32);
    vi.stubGlobal('localStorage', memoryStorage());
    const { id } = browserIdentity();
    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ id });
  });
});

describe('rememberCard', () => {
  it('round-trips the card and keeps the id', () => {
    const storage = memoryStorage();
    const { id } = browserIdentity(storage);
    const cardId = 'b'.repeat(32);
    rememberCard(cardId, storage);
    expect(browserIdentity(storage)).toEqual({ id, cardId });
  });

  it('makes the id first in a fresh storage, and never throws', () => {
    const storage = memoryStorage();
    rememberCard('c'.repeat(32), storage);
    expect(browserIdentity(storage)).toEqual({ id: expect.stringMatching(HEX32), cardId: 'c'.repeat(32) });
    expect(() => rememberCard('c'.repeat(32), blocked())).not.toThrow();
  });
});

describe('rememberJob', () => {
  it('round-trips the running job beside the identity, and forgets it', () => {
    const storage = memoryStorage();
    const { id } = browserIdentity(storage);
    rememberCard(id, storage);
    const job: RememberedJob = { jobId: 7, files: [[0, 'd'.repeat(32), 5]] };
    rememberJob(job, storage);
    expect(rememberedJob(storage)).toEqual(job);
    expect(browserIdentity(storage)).toEqual({ id, cardId: id });
    forgetJob(storage);
    expect(rememberedJob(storage)).toBeUndefined();
    expect(browserIdentity(storage)).toEqual({ id, cardId: id });
  });

  it('answers nothing, and never throws, without a usable storage', () => {
    const job: RememberedJob = { jobId: 7, files: [] };
    expect(() => rememberJob(job, blocked())).not.toThrow();
    expect(() => forgetJob(blocked())).not.toThrow();
    expect(rememberedJob(blocked())).toBeUndefined();
    expect(rememberedJob(memoryStorage())).toBeUndefined();
  });
});
