import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EJECT_IN_USE_MESSAGE } from '@aim/core/plugins';
import { CARD, devOf, manualTimer } from '../../test/helpers/fake-volumes.ts';
import type { InfoReply } from '../../test/helpers/fake-volumes.ts';
import { WinHelper } from '../win-helper.ts';
import type { HelperChild } from '../win-helper.ts';
import { listerFor } from './volume-lister.ts';
import { EJECT_ACCESS_DENIED_MESSAGE, EJECT_FAILED_MESSAGE, EJECT_REFUSED_MESSAGE } from './volume-lister-win.ts';
import { VolumesSource } from './volumes.ts';

/**
 * The Windows lister over the real client and the fake helper's wire protocol (Task 194's `--volumes=<file>`), on every platform: the helper's
 * reply shapes and error codes as they arrive through `WinHelper`, not as the in-process stand-in builds them. The stat is a stand-in that
 * reads the same script file (a letter present with media answers with the `dev` its serial implies).
 */
const FAKE = path.join(import.meta.dirname, '..', '..', 'test', 'fixtures', 'fake-win-helper.mjs');
const SECOND = { ...CARD, serial: '5E6F7A8B', label: 'SECOND' };

interface Script {
  [letter: string]: { info: InfoReply; eject?: { code: string; message?: string }; afterEject?: InfoReply };
}

let dir: string;
let script: string;
let logFile: string;
let helper: WinHelper | undefined;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'aim-volumes-helper-'));
  script = path.join(dir, 'volumes.json');
  logFile = path.join(dir, 'requests.log');
});

afterEach(async () => {
  await helper?.stop().catch(() => {});
  helper = undefined;
  await rm(dir, { recursive: true, force: true });
});

const write = (volumes: Script): Promise<void> => writeFile(script, JSON.stringify(volumes));

/** The letters the helper was asked to eject (its request log); the fake applies an ok eject to the letter, so the stat must too. */
async function ejectRequests(): Promise<string[]> {
  const text = await readFile(logFile, 'utf8').catch(() => '');
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { cmd: string; letter?: string })
    .filter((r) => r.cmd === 'volume.eject')
    .map((r) => String(r.letter));
}

/** The stat of a letter's root: answers with the dev of what the script holds there now, less what an ok eject did to the letter. */
async function statFromScript(root: string): Promise<{ dev: number }> {
  const volumes = JSON.parse(await readFile(script, 'utf8')) as Script;
  const letter = root.slice(0, 1);
  const entry = volumes[letter];
  const ok = entry !== undefined && entry.eject === undefined && (await ejectRequests()).includes(letter);
  let shown: InfoReply | undefined;
  if (entry !== undefined) shown = ok ? entry.afterEject : entry.info;
  if (shown === undefined || !shown.hasMedia) throw Object.assign(new Error('no media'), { code: shown === undefined ? 'ENOENT' : 'UNKNOWN' });
  return { dev: devOf(shown) };
}

async function start(volumes: Script): Promise<VolumesSource> {
  await write(volumes);
  helper = await WinHelper.start({
    path: FAKE,
    spawn: () => spawn(process.execPath, [FAKE, `--volumes=${script}`, `--log=${logFile}`], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }) as HelperChild,
    log: () => {},
    restart: 'once-a-minute',
  });
  const running = helper;
  const lister = listerFor('win32', { helper: () => running, log: () => {}, stat: statFromScript, timer: manualTimer().schedule });
  return new VolumesSource({ lister: lister!, instance: 'volumes', ownRoots: () => [], systemDrive: 'C:', log: () => {}, platform: 'win32' });
}

const requests = async (): Promise<string[]> => (await readFile(logFile, 'utf8')).split('\n').filter(Boolean).map((line) => (JSON.parse(line) as { cmd: string }).cmd);

describe('the volumes source over the helper protocol', { timeout: 20_000 }, () => {
  it('lists a card from the helper\'s reply and asks volume.info once, never volume.eject', async () => {
    const source = await start({ E: { info: CARD }, C: { info: { ...CARD, driveType: 'fixed', bus: 'nvme', serial: 'ECA8EE2BA8EDF3CC' } } });
    const [card, ...rest] = await source.poll();
    await source.poll();
    expect(rest).toEqual([]);
    expect(card).toMatchObject({ id: '1A2B-3C4D', devPath: 'E:\\', label: 'EOS_DIGITAL', fstype: 'exFAT' });
    const sent = await requests();
    expect(sent.filter((c) => c === 'volume.info')).toHaveLength(2);
    expect(sent).not.toContain('volume.eject');
  });

  it('ejects, and the helper\'s IN_USE, ACCESS_DENIED, REFUSED and FAILED arrive as refusals with their messages', async () => {
    const cases: Array<[string, string]> = [
      ['IN_USE', EJECT_IN_USE_MESSAGE],
      ['ACCESS_DENIED', EJECT_ACCESS_DENIED_MESSAGE],
      ['REFUSED', EJECT_REFUSED_MESSAGE],
      ['FAILED', EJECT_FAILED_MESSAGE],
    ];
    for (const [code, message] of cases) {
      const source = await start({ E: { info: CARD, eject: { code, message: 'the helper says no' } } });
      await source.poll();
      expect(await source.eject('1A2B-3C4D'), code).toEqual({ ejected: false, reason: 'in_use', message });
      await helper?.stop();
    }
  });

  it('an ok eject is ejected, and the poll after it lists nothing at the slot', async () => {
    const source = await start({ E: { info: CARD, afterEject: { ...CARD, bus: null, fstype: null, label: null, serial: null, size: null, hasMedia: false } } });
    await source.poll();
    expect(await source.eject('1A2B-3C4D')).toEqual({ ejected: true });
    expect(await source.poll()).toEqual([]);
    expect(await requests()).toContain('volume.eject');
  });

  it('review focus 2: rewriting the script with another serial under the same letter is one poll: the old id gone, the new one listed', async () => {
    const source = await start({ E: { info: CARD } });
    const [before] = await source.poll();
    await write({ E: { info: SECOND } });
    const [after] = await source.poll();
    expect([before?.id, after?.id]).toEqual(['1A2B-3C4D', '5E6F-7A8B']);
    expect([before?.devPath, after?.devPath]).toEqual(['E:\\', 'E:\\']);
  });

  it('refuses to eject a card swapped since the poll, before anything reaches the helper', async () => {
    const source = await start({ E: { info: CARD } });
    await source.poll();
    await write({ E: { info: SECOND } });
    expect(await source.eject('1A2B-3C4D')).toMatchObject({ ejected: false, reason: 'in_use' });
    expect(await requests()).not.toContain('volume.eject');
  });

  it('a helper without volume commands (the job helper, a fake started without --volumes) lists nothing and its eject is a refusal (R1119)', async () => {
    helper = await WinHelper.start({
      path: FAKE,
      spawn: () => spawn(process.execPath, [FAKE], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }) as HelperChild,
      log: () => {},
    });
    const running = helper;
    const lister = listerFor('win32', { helper: () => running, log: () => {}, stat: () => Promise.resolve({ dev: 1 }), timer: manualTimer().schedule });
    expect(await lister?.list()).toEqual([]);
    expect(await lister?.eject?.('E:\\')).toMatchObject({ ejected: false, reason: 'in_use' });
  });
});
