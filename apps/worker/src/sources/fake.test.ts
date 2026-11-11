import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FakeSource } from './fake.ts';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-fake-'));
  await mkdir(path.join(dir, 'basic', 'DCIM', '100X'), { recursive: true });
  await mkdir(path.join(dir, 'dupes', 'MISC'), { recursive: true });
  await mkdir(path.join(dir, '.hidden'));
  await writeFile(path.join(dir, 'basic', 'DCIM', '100X', 'A.JPG'), 'abcde');
  await writeFile(path.join(dir, 'basic', 'DCIM', '100X', 'B.JPG'), '123');
  await writeFile(path.join(dir, 'dupes', 'MISC', 'y.bin'), '12');
  await writeFile(path.join(dir, 'README.txt'), 'not a card');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('FakeSource', () => {
  it('lists subfolders as fake cards with total size', async () => {
    const src = new FakeSource(dir);
    expect(src.kind).toBe('fake');
    const devs = (await src.poll()).sort((a, b) => a.id.localeCompare(b.id));
    expect(devs).toEqual([
      {
        id: 'fake-basic',
        sourceKind: 'fake', sourceInstance: 'fake',
        label: 'basic',
        model: 'Fake card',
        fstype: 'fake',
        size: 8,
      },
      {
        id: 'fake-dupes',
        sourceKind: 'fake', sourceInstance: 'fake',
        label: 'dupes',
        model: 'Fake card',
        fstype: 'fake',
        size: 2,
      },
    ]);
  });

  it('returns [] when the directory is missing', async () => {
    expect(await new FakeSource(path.join(dir, 'nope')).poll()).toEqual([]);
  });

  it('opens a card as a directory session', async () => {
    const src = new FakeSource(dir);
    const devs = await src.poll();
    const basic = devs.find((d) => d.id === 'fake-basic')!;
    const dupes = devs.find((d) => d.id === 'fake-dupes')!;
    const s = await src.open(basic);
    expect(s.volumeId).toBe('fake-basic');
    expect(s.root).toBe(path.join(dir, 'basic'));
    expect(await s.hasCameraFolders()).toBe(true);
    const listed: string[] = [];
    for await (const f of s.list()) listed.push(f.relpath);
    expect(listed.toSorted()).toEqual(['DCIM/100X/A.JPG', 'DCIM/100X/B.JPG']);
    expect(await s.materialize({ relpath: 'DCIM/100X/A.JPG', size: 5, mtime: 0 })).toBe(
      path.join(dir, 'basic', 'DCIM/100X/A.JPG'),
    );
    await s.close();
    const s2 = await src.open(dupes);
    expect(await s2.hasCameraFolders()).toBe(false);
    await s2.close();
  });

  it('falls back to the id when the label is missing', async () => {
    const src = new FakeSource(dir);
    const s = await src.open({ id: 'fake-basic', sourceKind: 'fake', sourceInstance: 'fake' });
    expect(s.root).toBe(path.join(dir, 'basic'));
  });
});
