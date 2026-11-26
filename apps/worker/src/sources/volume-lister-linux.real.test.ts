import { LSBLK_ARGS, LSBLK_ENV } from '../lsblk.ts';
import { run } from '../sys.ts';
import { linuxLister } from './volume-lister-linux.ts';

/** The part of an lsblk node this test reads. */
interface Node {
  path?: string;
  mountpoints?: Array<string | null>;
  children?: Node[];
}

const subtree = (node: Node): Node[] => [node, ...(node.children ?? []).flatMap((child) => subtree(child))];

/**
 * The lister over the machine's real `lsblk` and its real folders (Task 235): the one case that is not over recorded text. It runs only on
 * Linux, where `lsblk` is; every rule of the lister runs on both machines over the recorded and written answers in volume-lister-linux.test.ts.
 */
describe.skipIf(process.platform !== 'linux')('the Linux lister against the real lsblk (Linux only: lsblk is a Linux program)', () => {
  it('lists without throwing and offers nothing that sits on the system disk', async () => {
    const lines: string[] = [];
    const volumes = await linuxLister({ run, log: (line) => lines.push(line) }).list();
    expect(Array.isArray(volumes)).toBe(true);
    // The system disk, read from lsblk's own answer: every node of a disk that has a node mounted at `/`.
    const answer = await run('lsblk', LSBLK_ARGS, { env: LSBLK_ENV, timeoutMs: 10_000 });
    const disks = (JSON.parse(answer.stdout) as { blockdevices: Node[] }).blockdevices;
    const onSystemDisk = new Set(disks.filter((disk) => subtree(disk).some((node) => node.mountpoints?.includes('/'))).flatMap((disk) => subtree(disk).map((node) => node.path)));
    expect(volumes.filter((volume) => onSystemDisk.has(volume.devPath))).toEqual([]);
    for (const volume of volumes) {
      expect(volume.mount, volume.devPath).not.toBe('/');
      expect(volume.removable).toBe(true);
    }
  });
});
