// The fake helper's volume commands (Task 194): Task 193's tests script `volume.info` and `volume.eject` replies through it, on
// every platform. The real commands are in win-helper-volumes.windows.test.ts.
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WinHelper } from './win-helper.ts';
import type { HelperChild } from './win-helper.ts';

const FAKE = path.join(import.meta.dirname, '..', 'test', 'fixtures', 'fake-win-helper.mjs');

const CARD = { driveType: 'removable', bus: 'usb', fstype: 'exFAT', label: 'EOS_DIGITAL', serial: '1A2B3C4D', size: 64_000_000_000, hasMedia: true };
const EMPTY_SLOT = { driveType: 'removable', bus: 'usb', fstype: null, label: null, serial: null, size: null, hasMedia: false };

let dir: string;
let script: string;
let helpers: WinHelper[] = [];

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-fake-volumes-'));
  script = path.join(dir, 'volumes.json');
  helpers = [];
});

afterEach(async () => {
  for (const h of helpers) await h.stop().catch(() => {});
  await rm(dir, { recursive: true, force: true });
});

async function startFake(volumes: unknown, ...extra: string[]): Promise<WinHelper> {
  if (volumes !== undefined) await writeFile(script, JSON.stringify(volumes));
  const args = volumes === undefined ? extra : [`--volumes=${script}`, ...extra];
  const helper = await WinHelper.start({
    path: FAKE,
    spawn: () => spawn(process.execPath, [FAKE, ...args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }) as HelperChild,
    log: () => {},
  });
  helpers.push(helper);
  return helper;
}

describe('the fake helper scripted with --volumes', { timeout: 20_000 }, () => {
  it('lists volume.info and volume.eject in hello only when it is scripted with volumes', async () => {
    const plain = await startFake(undefined);
    expect([plain.has('volume.info'), plain.has('volume.eject')]).toEqual([false, false]);
    const scripted = await startFake({});
    expect([scripted.has('volume.info'), scripted.has('volume.eject')]).toEqual([true, true]);
    expect(scripted.has('job.adopt')).toBe(true);
  });

  it('answers volume.info with the scripted reply of the letter, in any case and with or without the colon', async () => {
    const helper = await startFake({ E: { info: CARD } });
    for (const letter of ['E', 'e', 'E:', 'e:']) {
      expect(await helper.request('volume.info', { letter }), letter).toEqual(CARD);
    }
  });

  it('answers an empty reader slot as a letter with no media', async () => {
    const helper = await startFake({ F: { info: EMPTY_SLOT } });
    expect(await helper.request('volume.info', { letter: 'F' })).toEqual(EMPTY_SLOT);
  });

  it('answers NOT_FOUND for a letter the script does not hold, for both commands', async () => {
    const helper = await startFake({ E: { info: CARD } });
    await expect(helper.request('volume.info', { letter: 'Q' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(helper.request('volume.eject', { letter: 'Q' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('answers BAD_REQUEST for a letter that is not one drive letter', async () => {
    const helper = await startFake({ E: { info: CARD } });
    for (const letter of [undefined, '', 'EF', '1', 5, 'E:\\']) {
      await expect(helper.request('volume.info', { letter }), String(letter)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(helper.request('volume.eject', { letter }), String(letter)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
  });

  it('reads the script again for every request, so a test can put a different card in the same letter', async () => {
    const helper = await startFake({ E: { info: CARD } });
    expect(await helper.request<{ serial: string }>('volume.info', { letter: 'E' })).toMatchObject({ serial: '1A2B3C4D' });
    await writeFile(script, JSON.stringify({ E: { info: { ...CARD, serial: '5E6F7A8B' } } }));
    expect(await helper.request<{ serial: string }>('volume.info', { letter: 'E' })).toMatchObject({ serial: '5E6F7A8B' });
  });

  it('ejects with ok by default and then answers as the script says afterwards', async () => {
    const helper = await startFake({ E: { info: CARD, afterEject: EMPTY_SLOT } });
    expect(await helper.request('volume.eject', { letter: 'E' })).toEqual({});
    expect(await helper.request('volume.info', { letter: 'E' })).toEqual(EMPTY_SLOT);
  });

  it('a letter without an afterEject reply is gone after its eject (a USB stick)', async () => {
    const helper = await startFake({ E: { info: CARD } });
    await helper.request('volume.eject', { letter: 'E' });
    await expect(helper.request('volume.info', { letter: 'E' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('answers the scripted refusal of an eject and leaves the volume as it was', async () => {
    const helper = await startFake({ E: { info: CARD, eject: { code: 'IN_USE', message: 'Another program is using the volume' } } });
    await expect(helper.request('volume.eject', { letter: 'E' })).rejects.toMatchObject({ code: 'IN_USE', message: 'Another program is using the volume' });
    expect(await helper.request('volume.info', { letter: 'E' })).toEqual(CARD);
  });

  it('puts the next card of a reader slot that never lost its letter under the same letter again', async () => {
    const helper = await startFake({ E: { info: CARD, afterEject: EMPTY_SLOT } });
    await helper.request('volume.eject', { letter: 'E' });
    // The script changes: another card in the same slot. The eject of the old card no longer applies.
    await writeFile(script, JSON.stringify({ E: { info: { ...CARD, serial: '00FF00FF' }, afterEject: EMPTY_SLOT } }));
    expect(await helper.request<{ serial: string }>('volume.info', { letter: 'E' })).toMatchObject({ hasMedia: true, serial: '00FF00FF' });
  });
});
