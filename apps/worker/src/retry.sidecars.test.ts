import { migrateDb, openDb } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { SourceFile, SourceSession } from '@aim/core/plugins';
import { DEFAULT_EXTENSIONS, parseExtensions } from '@aim/core/settings';
import { afterEach, describe, expect, it } from 'vitest';
import type { JobState, MountedCard } from './importer/state.ts';
import { listsSidecars } from './importer/state.ts';
import { retryInventory } from './retry.ts';
import type { RetryPlan } from './retry.ts';

/**
 * A retry scans the card as the job it retries did (R519): an upload lists no sidecars, so a P2 clip's essential audio
 * channel stays a media file there; any other session lists them, and the channel is the clip's sidecar.
 */

const LISTING = ['CONTENTS/VIDEO/0001AB.MXF', 'CONTENTS/AUDIO/0001AB00.MXF', 'CONTENTS/PROXY/0001AB.MP4'];

function session(kind: SourceSession['kind']): SourceSession {
  return {
    volumeId: 'vol',
    kind,
    hasCameraFolders: () => Promise.resolve(false),
    list: async function* () {
      for (const relpath of LISTING) yield { relpath, size: 10, mtime: 100 } satisfies SourceFile;
    },
    materialize: () => Promise.reject(new Error('unused')),
    close: () => Promise.resolve(),
  } as unknown as SourceSession;
}

let db: Db | undefined;
afterEach(() => {
  db?.sqlite.close();
  db = undefined;
});

/** The sidecar entries a retry's scan kept for a card whose session is `kind`. */
async function sidecarsKept(kind: SourceSession['kind']): Promise<string[]> {
  db = openDb(':memory:');
  migrateDb(db);
  const st = { deps: { db }, job: { id: 1, volumeId: 'vol' }, sidecarSources: new Map<string, SourceFile>(), log: () => undefined } as unknown as JobState;
  const card = { session: session(kind), resolved: { extensions: parseExtensions(DEFAULT_EXTENSIONS) }, instances: [] } as unknown as MountedCard;
  await retryInventory(st, card, { files: [] } as unknown as RetryPlan);
  return [...st.sidecarSources.keys()].sort((a, b) => a.localeCompare(b));
}

describe('a retry’s scan lists sidecars as the original job’s did', () => {
  it('asks the session: every kind but an upload lists them', () => {
    expect([undefined, 'block', 'ptp', 'drop', 'upload'].map((kind) => listsSidecars({ kind }))).toEqual([true, true, true, true, false]);
  });

  it('keeps the audio channel and the proxy of a card as the clip’s sidecars', async () => {
    expect(await sidecarsKept('drop')).toEqual(['CONTENTS/AUDIO/0001AB00.MXF', 'CONTENTS/PROXY/0001AB.MP4']);
  });

  it('keeps the essential audio channel of an upload a media file: only the optional proxy is paired away', async () => {
    expect(await sidecarsKept('upload')).toEqual(['CONTENTS/PROXY/0001AB.MP4']);
  });
});
