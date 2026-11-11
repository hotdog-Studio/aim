import path from 'node:path';
import type { MediaFile } from '@aim/core/plugins';
import { readsCard } from './release.ts';
import type { FinalFileStatus } from '../counters.ts';
import type { PendingFile } from './state.ts';

/** `readsCard` (C1-07, SW-B-03): whether the job still has to read the card for one file. */

const CARD = path.resolve('/mnt/card');
const WORK = path.resolve('/config/work/1');

const media = (dir: string, name = 'DSC1.JPG'): MediaFile => ({ path: path.join(dir, name), sourcePath: path.join(CARD, name) }) as MediaFile;

/** A pending file of the job: its original `original`, derived/exported `outputs` when a transform ran. */
function pending(over: { original?: MediaFile; outputs?: MediaFile[]; final?: FinalFileStatus; sidecars?: string[]; support?: boolean; localPath?: string }): PendingFile {
  const original = over.original ?? media(CARD);
  return {
    scanned: { sidecars: over.sidecars ?? [], support: over.support === true ? { due: [] } : undefined },
    localPath: over.localPath ?? path.join(CARD, 'DSC1.JPG'),
    media: original,
    outputs: over.outputs,
    final: over.final,
    results: [],
  } as unknown as PendingFile;
}

const noFinishReads = { finishReads: false };
const finishReads = { finishReads: true };

describe('readsCard', () => {
  it('is true while an unsettled file is exported from the card itself', () => {
    expect(readsCard(pending({}), CARD, noFinishReads)).toBe(true);
  });

  it("is false for an unsettled file whose exported files are all outside the card, though its original stays on it: a 'Keep original: off' transform (SW-B-03)", () => {
    const derived = media(WORK, 'DSC1.dng');
    expect(readsCard(pending({ outputs: [derived] }), CARD, noFinishReads)).toBe(false);
  });

  it('is false for a settled file with nothing left to read, and for a file whose exported copy is local', () => {
    expect(readsCard(pending({ final: 'imported' }), CARD, noFinishReads)).toBe(false);
    expect(readsCard(pending({ original: media(WORK) }), CARD, noFinishReads)).toBe(false);
  });

  it("is true while the job's finish phase will read the original on the card, for a file that landed or may still land (C1-07)", () => {
    for (const final of [undefined, 'imported', 'partial', 'skipped'] as const) {
      expect(readsCard(pending({ final }), CARD, finishReads), String(final)).toBe(true);
    }
  });

  it('is false for the finish phase when the file failed or was cancelled, is a support file, or its original is not on the card', () => {
    for (const final of ['failed', 'cancelled'] as const) {
      expect(readsCard(pending({ final }), CARD, finishReads), final).toBe(false);
    }
    expect(readsCard(pending({ final: 'imported', support: true }), CARD, finishReads)).toBe(false);
    expect(readsCard(pending({ final: 'imported', original: media(WORK) }), CARD, finishReads)).toBe(false);
  });

  it("is true for an unsettled file with sidecars that a later instance reads from the card beside the original's source (SW-B-03)", () => {
    const local = pending({ original: media(WORK), sidecars: ['DSC1.xmp'] });
    expect(readsCard(local, CARD, noFinishReads)).toBe(true);
    // Settled: every instance that copies sidecars has read them.
    expect(readsCard(pending({ original: media(WORK), sidecars: ['DSC1.xmp'], final: 'imported' }), CARD, noFinishReads)).toBe(false);
    // A clip that is not on the card (a camera's download) has no sidecars there to read.
    expect(readsCard(pending({ original: media(WORK), sidecars: ['DSC1.xmp'], localPath: path.join(WORK, 'DSC1.JPG') }), CARD, noFinishReads)).toBe(false);
  });

  it('is false for a file the job never dated: it has nothing to export and settles failed', () => {
    const undated = { ...pending({}), media: undefined } as unknown as PendingFile;
    expect(readsCard(undated, CARD, finishReads)).toBe(false);
  });
});
