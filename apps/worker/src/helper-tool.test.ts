import { tmpdir } from 'node:os';
import path from 'node:path';
import { withHelperTool } from './helper-tool.ts';
import { HELPER_TOOL } from './tool-needs.ts';
import type { ToolLookup } from './tool-needs.ts';

/** The Windows helper as the tools report looks for it: by its path, as a file, never by the tools folder or PATH. */
const FILE = path.join(tmpdir(), 'AIM', 'app', 'helper', 'aim-helper.exe');

const base: ToolLookup = (name) => Promise.resolve(name === 'ffmpeg' ? { name, path: 'C:/tools/ffmpeg.exe', via: 'tools', runnable: true } : undefined);

describe('the helper in the tools report', () => {
  it('is found at its path when the file is there, as a program AIM can start, from the build folder', async () => {
    const lookup = withHelperTool(base, FILE, () => true);
    expect(await lookup(HELPER_TOOL)).toEqual({ name: HELPER_TOOL, path: FILE, via: 'tools', runnable: true });
  });

  it('is not found when the file is not there', async () => {
    expect(await withHelperTool(base, FILE, () => false)(HELPER_TOOL)).toBeUndefined();
  });

  it('is not found for a path that is not absolute, as the worker does not start such a helper either', async () => {
    expect(await withHelperTool(base, 'aim-helper.exe', () => true)(HELPER_TOOL)).toBeUndefined();
    expect(await withHelperTool(base, '', () => true)(HELPER_TOOL)).toBeUndefined();
  });

  it('asks the file system about that one path only, and leaves every other tool to the lookup it wraps', async () => {
    const asked: string[] = [];
    const lookup = withHelperTool(base, FILE, (file) => {
      asked.push(file);
      return true;
    });
    expect((await lookup('ffmpeg'))?.path).toBe('C:/tools/ffmpeg.exe');
    expect(await lookup('rclone')).toBeUndefined();
    expect(asked).toEqual([]);
    await lookup(HELPER_TOOL);
    expect(asked).toEqual([FILE]);
  });

  it('never hands the helper’s name to the wrapped lookup, so PATH and the tools folder are not searched for it', async () => {
    const seen: string[] = [];
    const lookup = withHelperTool(
      (name) => {
        seen.push(name);
        return Promise.resolve(undefined);
      },
      FILE,
      () => false,
    );
    await lookup(HELPER_TOOL);
    expect(seen).toEqual([]);
  });
});
