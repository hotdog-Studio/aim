import { describe, expect, it } from 'vitest';
import { FINISHING_MARK, MARK_FRESH_MS, MARK_WRITE_GAP_MS, createFinishingMark } from './finishing-mark.ts';
import type { MarkIo } from './finishing-mark.ts';

/** A folder on a clock of its own: the files are a map from name to the time they were last written. */
function folder(options: { writeFails?: boolean } = {}) {
  let time = 1_000_000;
  const files = new Map<string, number>();
  const writes: string[] = [];
  const texts: string[] = [];
  const io: MarkIo = {
    writeFile: (file, text) => {
      if (options.writeFails === true) return Promise.reject(new Error('the folder is read-only'));
      writes.push(file);
      texts.push(text);
      files.set(file, time);
      return Promise.resolve();
    },
    modifiedMs: (file) => {
      const at = files.get(file);
      return at === undefined ? Promise.reject(new Error('ENOENT')) : Promise.resolve(at);
    },
    remove: (file) => {
      files.delete(file);
      return Promise.resolve();
    },
  };
  return {
    io,
    files,
    writes,
    texts,
    advance: (ms: number) => {
      time += ms;
    },
    mark: () => createFinishingMark('C:\\data\\window', io, () => time),
  };
}

describe('the mark an AIM that is finishing a file leaves for the installer', () => {
  it('is a file in the folder it is given, and is fresh once it has been touched', async () => {
    const f = folder();
    const mark = f.mark();
    expect(await mark.fresh()).toBe(false);
    await mark.touch();
    expect(f.writes).toHaveLength(1);
    expect(f.writes[0]).toMatch(new RegExp(String.raw`${FINISHING_MARK}$`));
    expect(await mark.fresh()).toBe(true);
  });

  it('is no longer fresh when its last touch is older than the freshness (an AIM that was killed leaves one behind)', async () => {
    const f = folder();
    const mark = f.mark();
    await mark.touch();
    f.advance(MARK_FRESH_MS - 1);
    expect(await mark.fresh()).toBe(true);
    f.advance(1);
    expect(await mark.fresh()).toBe(false);
  });

  it('is not fresh when it is dated in the future by more than two seconds (the clock was set back after a killed AIM left it), and is fresh within the two seconds of two clocks', async () => {
    const f = folder();
    const mark = f.mark();
    await mark.touch();
    f.advance(-2000);
    expect(await mark.fresh()).toBe(true);
    f.advance(-1);
    expect(await mark.fresh()).toBe(false);
    f.advance(-60 * 60_000);
    expect(await mark.fresh()).toBe(false);
  });

  it('writes a different content each time it is written, so that its time changes on any file system', async () => {
    const f = folder();
    const mark = f.mark();
    await mark.touch();
    f.advance(MARK_WRITE_GAP_MS);
    await mark.touch();
    expect(f.texts).toHaveLength(2);
    expect(f.texts[0]).not.toBe(f.texts[1]);
  });

  it('is written at most once in the write gap, however often the AIM is told it is finishing', async () => {
    const f = folder();
    const mark = f.mark();
    await mark.touch();
    f.advance(MARK_WRITE_GAP_MS - 1);
    await mark.touch();
    expect(f.writes).toHaveLength(1);
    f.advance(1);
    await mark.touch();
    expect(f.writes).toHaveLength(2);
  });

  it('is removed by clear, and is written again by a touch after it', async () => {
    const f = folder();
    const mark = f.mark();
    await mark.touch();
    await mark.clear();
    expect(await mark.fresh()).toBe(false);
    await mark.touch();
    expect(f.writes).toHaveLength(2);
    expect(await mark.fresh()).toBe(true);
  });

  it('keeps its freshness shorter than the stop it speaks for and longer than a report the worker sends once a second', () => {
    expect(MARK_FRESH_MS).toBeGreaterThan(5_000);
    expect(MARK_FRESH_MS).toBeLessThan(60_000);
    expect(MARK_WRITE_GAP_MS).toBeLessThan(MARK_FRESH_MS / 2);
  });

  it('rejects when it cannot be written, and is written again by the next touch (nothing is remembered of a failed write)', async () => {
    const failing = folder({ writeFails: true });
    const mark = failing.mark();
    await expect(mark.touch()).rejects.toThrow('read-only');
    await expect(mark.touch()).rejects.toThrow('read-only');
  });

  it('says not fresh, and does not reject, when the folder cannot be read', async () => {
    const f = folder();
    f.io.modifiedMs = () => Promise.reject(new Error('access denied'));
    expect(await f.mark().fresh()).toBe(false);
  });
});
