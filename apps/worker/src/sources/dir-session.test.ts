import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fixtureCard } from '../../../../test/helpers/cards.ts';
import { DirSession } from './dir-session.ts';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'aim-dirsession-'));
  await mkdir(path.join(root, 'DCIM', '100X'), { recursive: true });
  await writeFile(path.join(root, 'DCIM', '100X', 'A.JPG'), 'a');
  await writeFile(path.join(root, 'DCIM', '100X', 'B.JPG'), 'b');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A session whose unmount waits until the test ends it; `unmounts` counts the calls. */
function slowUnmount() {
  let end = (): void => {};
  const state = { unmounts: 0 };
  const session = new DirSession('card', root, () => {
    state.unmounts++;
    return new Promise<void>((resolve) => {
      end = resolve;
    });
  });
  return { session, state, end: () => end() };
}

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

async function listed(session: DirSession): Promise<string[]> {
  const relpaths: string[] = [];
  for await (const f of session.list()) relpaths.push(f.relpath);
  return relpaths;
}

describe('DirSession options', () => {
  it('without options has no kind, looks for camera folders and lists the whole tree', async () => {
    const session = new DirSession('card', root, async () => {});
    expect([session.kind, await session.hasCameraFolders(), await listed(session)]).toEqual([undefined, true, ['DCIM/100X/A.JPG', 'DCIM/100X/B.JPG']]);
  });

  it('a drop session carries kind drop and is never gated by DCIM', async () => {
    const folder = path.join(root, 'phone');
    await mkdir(folder);
    const session = new DirSession('drop-phone', folder, async () => {}, { kind: 'drop' });
    expect([session.kind, await session.hasCameraFolders()]).toEqual(['drop', true]);
  });

  it.each([
    ['basic', true],
    ['sony-xavc', true],
    ['avchd', true],
    ['canon-cinema', true],
    ['p2', true],
    ['xdroot', true],
    ['braw', true],
    ['red', true],
    ['zoom-recorder', true],
    ['nodcim', false],
    ['usb-stick', false],
  ])('finds camera folders on the %s fixture card: %s', async (card, expected) => {
    const session = new DirSession(card, fixtureCard(card), async () => {});
    expect(await session.hasCameraFolders()).toBe(expected);
  });

  it('finds camera folders whatever the letter case of the folder names', async () => {
    const lower = path.join(root, 'lower');
    await mkdir(path.join(lower, 'private', 'avchd'), { recursive: true });
    expect(await new DirSession('card', lower, async () => {}).hasCameraFolders()).toBe(true);
  });

  it('finds no camera folders when PRIVATE holds none of the known ones', async () => {
    const other = path.join(root, 'other');
    await mkdir(path.join(other, 'PRIVATE', 'SOMETHING'), { recursive: true });
    expect(await new DirSession('card', other, async () => {}).hasCameraFolders()).toBe(false);
  });

  it('finds no camera folders in an unreadable or missing root', async () => {
    expect(await new DirSession('card', path.join(root, 'missing'), async () => {}).hasCameraFolders()).toBe(false);
  });

  it('maxDepth 1 lists only the files at the root, never the folders under it', async () => {
    await writeFile(path.join(root, 'TOP.JPG'), 't');
    await writeFile(path.join(root, '.stignore'), 's');
    const session = new DirSession('drop-', root, async () => {}, { kind: 'drop', maxDepth: 1 });
    expect(await listed(session)).toEqual(['.stignore', 'TOP.JPG']);
  });
});

describe('DirSession.close', () => {
  it('makes a second close() wait for the unmount the first one started, and unmounts once', async () => {
    const { session, state, end } = slowUnmount();
    let secondDone = false;
    const first = session.close();
    const second = session.close().then(() => {
      secondDone = true;
    });
    await tick();
    expect(secondDone).toBe(false);
    end();
    await Promise.all([first, second]);
    expect(secondDone).toBe(true);
    expect(state.unmounts).toBe(1);
  });

  it('refuses list() and materialize() from the moment close() starts, before the unmount ends', async () => {
    const { session, end } = slowUnmount();
    const closing = session.close();
    await expect(session.materialize({ relpath: 'DCIM/100X/A.JPG', size: 1, mtime: 0 })).rejects.toThrow(
      'Card card is unmounted',
    );
    await expect(session.list()[Symbol.asyncIterator]().next()).rejects.toThrow('Card card is unmounted');
    end();
    await closing;
  });

  it('stops a listing that close() overtook instead of listing the bare mount point', async () => {
    const { session, end } = slowUnmount();
    const files = session.list()[Symbol.asyncIterator]();
    expect((await files.next()).value).toMatchObject({ relpath: 'DCIM/100X/A.JPG' });
    const closing = session.close();
    await expect(files.next()).rejects.toThrow('Card card is unmounted');
    end();
    await closing;
  });
});
