// The move of the downloaded file into the AppImage's folder goes through the shell's own retry (rename-retry.ts), like every finished file put in place: a refusal that a scanner
// or an indexer causes for a moment is tried again, and a mount boundary (EXDEV) is not, so the copy takes over at once. Every file system call here is a fake.
import { describe, expect, it, vi } from 'vitest';
import { RENAME_RETRY_WAITS_MS } from './rename-retry.ts';
import { installFilesWith, stageAppImage } from './update-install.ts';
import type { InstallFiles } from './update-install.ts';

const code = (name: string): Error => Object.assign(new Error(`${name}: refused`), { code: name });

describe('the move into the AppImage folder', () => {
  it('survives one refusal (EPERM once, then through): it waits the first wait and moves the file', async () => {
    const rename = vi.fn<(from: string, to: string) => Promise<void>>().mockRejectedValueOnce(code('EPERM')).mockResolvedValue(undefined);
    const wait = vi.fn<(ms: number) => Promise<void>>(() => Promise.resolve());
    await installFilesWith({ rename, wait }).move('/cache/AIM.AppImage', '/apps/.aim-update-copy/AIM.AppImage');
    expect(rename).toHaveBeenCalledTimes(2);
    expect(wait.mock.calls).toEqual([[RENAME_RETRY_WAITS_MS[0]]]);
  });

  it('does not retry a mount boundary: EXDEV surfaces at once, with no wait', async () => {
    const rename = vi.fn<(from: string, to: string) => Promise<void>>().mockRejectedValue(code('EXDEV'));
    const wait = vi.fn<(ms: number) => Promise<void>>(() => Promise.resolve());
    await expect(installFilesWith({ rename, wait }).move('/a', '/b')).rejects.toMatchObject({ code: 'EXDEV' });
    expect(rename).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });

  it('a refusal that stays surfaces after the six retries, as the old sentence: "AIM may not write next to its AppImage."', async () => {
    const rename = vi.fn<(from: string, to: string) => Promise<void>>().mockRejectedValue(code('EACCES'));
    const wait = vi.fn<(ms: number) => Promise<void>>(() => Promise.resolve());
    const files: InstallFiles = {
      ...installFilesWith({ rename, wait }),
      stat: (target) => (target === '/apps' ? { size: 0, regular: false } : { size: 5, regular: true }),
      makeFolder: () => undefined,
      remove: () => undefined,
    };
    const staged = await stageAppImage(files, '/apps/AIM.AppImage', { path: '/cache/AIM-2.AppImage', size: 5 });
    expect(staged).toMatchObject({ ok: false, reason: expect.stringMatching(/may not write next to its AppImage/) });
    expect(rename).toHaveBeenCalledTimes(RENAME_RETRY_WAITS_MS.length + 1);
    expect(wait.mock.calls.map(([ms]) => ms)).toEqual([...RENAME_RETRY_WAITS_MS]);
  });

  /** A disk of two files and a folder whose rename is the fake given: staging goes through the real retry over it. */
  function stagingOver(rename: (from: string, to: string) => Promise<void>) {
    const present = new Map<string, number>([['/cache/AIM-2.AppImage', 5], ['/apps', 0]]);
    const copied: string[] = [];
    const wait = vi.fn<(ms: number) => Promise<void>>(() => Promise.resolve());
    const files: InstallFiles = {
      ...installFilesWith({
        rename: async (from, to) => {
          await rename(from, to);
          present.set(to, present.get(from) ?? 0);
        },
        wait,
      }),
      stat: (target) => (present.has(target) ? { size: present.get(target) ?? 0, regular: target !== '/apps' } : undefined),
      freeBytes: () => 1000,
      makeFolder: () => undefined,
      copy: (from, to) => {
        copied.push(`${from} ${to}`);
        present.set(to, present.get(from) ?? 0);
        return Promise.resolve();
      },
      remove: () => undefined,
    };
    return { files, copied, wait, stage: () => stageAppImage(files, '/apps/AIM.AppImage', { path: '/cache/AIM-2.AppImage', size: 5 }) };
  }

  it('the staging stages the file by a move after one refused move (EPERM once, then through), and copies nothing', async () => {
    const rename = vi.fn<(from: string, to: string) => Promise<void>>().mockRejectedValueOnce(code('EPERM')).mockResolvedValue(undefined);
    const over = stagingOver(rename);
    expect(await over.stage()).toMatchObject({ ok: true, how: 'rename', source: '/cache/AIM-2.AppImage', file: '/apps/.aim-update-copy/AIM-2.AppImage' });
    expect(rename).toHaveBeenCalledTimes(2);
    expect(over.copied).toEqual([]);
  });

  it('the staging goes to the copy at once on EXDEV: one move, no wait, one copy', async () => {
    const rename = vi.fn<(from: string, to: string) => Promise<void>>().mockRejectedValue(code('EXDEV'));
    const over = stagingOver(rename);
    expect(await over.stage()).toMatchObject({ ok: true, how: 'copy', source: '/cache/AIM-2.AppImage' });
    expect(rename).toHaveBeenCalledTimes(1);
    expect(over.wait).not.toHaveBeenCalled();
    expect(over.copied).toHaveLength(1);
  });
});
