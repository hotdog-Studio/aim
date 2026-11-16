import { EJECT_IN_USE_MESSAGE } from '@aim/core/plugins';
import { CARD, FIXED_DISK, FakeVolumes, devOf, manualTimer } from '../../test/helpers/fake-volumes.ts';
import type { InfoReply } from '../../test/helpers/fake-volumes.ts';
import { EJECT_DEADLINE_MS } from '../devices.ts';
import { HelperError } from '../win-helper.ts';
import { listerFor } from './volume-lister.ts';
import type { VolumeInfo, VolumeLister } from './volume-lister.ts';
import {
  EJECT_ACCESS_DENIED_MESSAGE,
  EJECT_BUDGET_MS,
  EJECT_CHANGED_MESSAGE,
  EJECT_FAILED_MESSAGE,
  EJECT_MIN_REQUEST_MS,
  EJECT_NO_ANSWER_MESSAGE,
  EJECT_NO_HELPER_MESSAGE,
  EJECT_REFUSED_MESSAGE,
  EJECT_REQUEST_TIMEOUT_MS,
  EJECT_STAT_TIMEOUT_MS,
  EJECT_STILL_THERE_MESSAGE,
  letterOfRoot,
  readInfo,
} from './volume-lister-win.ts';

/**
 * The Windows volume lister (Task 193, design 6.1): the cheap stat poll, the helper asked only when a letter's `dev` changes, the card
 * safety of the eject. It runs on a pretend machine (`FakeVolumes`) on every platform; the real helper is `volumes.windows.test.ts`.
 */

let world: FakeVolumes;
let timer: ReturnType<typeof manualTimer>;
let log: string[];
let helperUp: boolean;
/** The lister's monotonic clock (ms): a test moves it inside a stat to spend the eject's budget. */
let clock: number;

function makeLister(): VolumeLister {
  const lister = listerFor('win32', {
    helper: () => (helperUp ? world.helper : undefined),
    log: (line) => log.push(line),
    stat: world.stat,
    timer: timer.schedule,
    now: () => clock,
  });
  if (lister === undefined) throw new Error('win32 has a lister');
  return lister;
}

beforeEach(() => {
  world = new FakeVolumes();
  timer = manualTimer();
  log = [];
  helperUp = true;
  clock = 0;
});

const mounts = (infos: VolumeInfo[]): string[] => infos.map((i) => i.mount);
const SECOND = { ...CARD, serial: '5E6F7A8B', label: 'SECOND' };

describe('listerFor', () => {
  it.each(['linux', 'darwin'] as const)('has no lister on %s: nothing of the volumes source runs there', (platform) => {
    expect(listerFor(platform, { helper: () => undefined, log: () => {} })).toBeUndefined();
  });

  it('has one on win32', () => {
    expect(listerFor('win32', { helper: () => undefined, log: () => {} })).toBeDefined();
  });
});

describe('the Windows lister without a device helper (R1115, amended by R1118)', () => {
  it('lists nothing for a volume it never identified, whether the helper is gone or lacks volume.info, and asks it nothing', async () => {
    world.put('E', CARD);
    helperUp = false;
    expect(await makeLister().list()).toEqual([]);
    expect(world.requests).toEqual([]);
    helperUp = true;
    world.commands.delete('volume.info');
    expect(await makeLister().list()).toEqual([]);
    expect(world.requests).toEqual([]);
  });

  it('R1118 A: a card already identified stays listed, unchanged, while the helper is down, restarting or gone, and nothing is asked', async () => {
    world.put('E', CARD);
    const lister = makeLister();
    const [card] = await lister.list();
    helperUp = false;
    const [kept] = await lister.list();
    expect(kept).toBe(card);
    helperUp = true;
    world.commands.delete('volume.info');
    expect((await lister.list())[0]).toBe(card);
    expect(world.infos()).toEqual(['E']);
  });

  it('R1118 A: a new volume is not listed while the helper is down (no guess from stat alone), and is identified when the helper is back', async () => {
    world.put('E', CARD);
    const lister = makeLister();
    await lister.list();
    helperUp = false;
    world.put('F', SECOND);
    expect(mounts(await lister.list())).toEqual(['E:\\']);
    expect(mounts(await lister.list())).toEqual(['E:\\']);
    helperUp = true;
    expect(mounts(await lister.list())).toEqual(['E:\\', 'F:\\']);
    expect(world.infos()).toEqual(['E', 'F']);
  });

  it('R1118 A: a card whose dev changed while the helper is down is removed and nothing new is listed in its place, until the helper answers', async () => {
    world.put('E', CARD);
    const lister = makeLister();
    await lister.list();
    helperUp = false;
    world.put('E', SECOND);
    expect(await lister.list()).toEqual([]);
    helperUp = true;
    const [fresh] = await lister.list();
    expect(fresh?.serial).toBe('5E6F7A8B');
  });

  it('R1118 A: a card pulled while the helper is down is gone at once (the stat fails)', async () => {
    world.put('E', CARD);
    const lister = makeLister();
    await lister.list();
    helperUp = false;
    world.pull('E');
    expect(await lister.list()).toEqual([]);
  });
});

describe('R1118 B: a stat that times out is not a card gone', () => {
  const hungPoll = async (lister: VolumeLister): Promise<VolumeInfo[]> => {
    const poll = lister.list();
    // Every letter that can answer has answered (its timer is cancelled); only the hung one is left to give up on.
    await vi.waitFor(() => expect(timer.size).toBe(1));
    timer.fire();
    return poll;
  };

  it('keeps an identified card listed, with its cached description, for the poll whose stat timed out', async () => {
    world.put('E', CARD);
    const lister = makeLister();
    const [card] = await lister.list();
    world.hang('E');
    const [kept] = await hungPoll(lister);
    expect(kept).toBe(card);
    // D94: the poll whose timer ran out says nothing; the next one finds the stat still open and says it.
    expect(log.some((l) => l.includes('did not answer'))).toBe(false);
    expect((await lister.list())[0]).toBe(card);
    expect(log.some((l) => l.includes('E:\\') && l.includes('did not answer'))).toBe(true);
  });

  it('has at most one outstanding stat per letter: later polls keep the card without a second stat, and the letter is stat\'d again once the first has settled', async () => {
    world.put('E', CARD);
    const lister = makeLister();
    const [card] = await lister.list();
    world.hang('E');
    await hungPoll(lister);
    const askedAbout = (): number => world.statted.filter((r) => r === 'E:\\').length;
    const before = askedAbout();
    expect((await lister.list())[0]).toBe(card);
    expect((await lister.list())[0]).toBe(card);
    expect(askedAbout()).toBe(before);
    world.release('E');
    await Promise.resolve();
    expect((await lister.list())[0]).toBe(card);
    expect(askedAbout()).toBe(before + 1);
  });

  it('removes the card when the stat that was hanging fails at last, or the next stat fails', async () => {
    world.put('E', CARD);
    const lister = makeLister();
    await lister.list();
    world.hang('E');
    await hungPoll(lister);
    world.release('E');
    world.pull('E');
    await Promise.resolve();
    expect(await lister.list()).toEqual([]);
  });

  it('never admits a new card on a letter whose stat times out, and never asks the helper about it', async () => {
    world.put('F', SECOND);
    world.hang('F');
    const lister = makeLister();
    expect(await hungPoll(lister)).toEqual([]);
    expect(world.infos()).toEqual([]);
  });

  it('keeps the old card of a slot whose stat times out even though a new card may be in it: only an answer can replace it', async () => {
    world.put('E', CARD);
    const lister = makeLister();
    const [card] = await lister.list();
    world.put('E', SECOND);
    world.hang('E');
    expect((await hungPoll(lister))[0]).toBe(card);
  });
});

describe('R1118: never listed after an eject, whatever the helper or the stat do next', () => {
  it('an ok eject, then the helper goes down and the stat of the slot times out: the card is not listed', async () => {
    world.put('E', CARD);
    const lister = makeLister();
    const [card] = await lister.list();
    expect(await lister.eject?.('E:\\', card)).toEqual({ ejected: true });
    helperUp = false;
    world.hang('E');
    const poll = lister.list();
    // Every letter that can answer has answered (its timer is cancelled); only the hung one is left to give up on.
    await vi.waitFor(() => expect(timer.size).toBe(1));
    timer.fire();
    expect(await poll).toEqual([]);
  });

  it('an ok eject, then the helper goes down while the volume still answers a stat with the same dev: the card is not listed (nothing can identify it)', async () => {
    world.put('E', CARD);
    const lister = makeLister();
    const [card] = await lister.list();
    world.emptySlotAfterEject = false;
    expect(await lister.eject?.('E:\\', card)).toEqual({ ejected: true });
    world.put('E', CARD);
    helperUp = false;
    expect(await lister.list()).toEqual([]);
    helperUp = true;
    expect(mounts(await lister.list())).toEqual(['E:\\']);
  });

  it('NOT_FOUND after the helper reports no volume is ejected only on a stat that fails, and then nothing stays cached', async () => {
    world.put('E', CARD);
    const lister = makeLister();
    const [card] = await lister.list();
    world.ejectRefusals.set('E', { code: 'NOT_FOUND', effect: () => world.pull('E') });
    expect(await lister.eject?.('E:\\', card)).toEqual({ ejected: true });
    helperUp = false;
    expect(await lister.list()).toEqual([]);
  });
});

describe('the cheap poll', () => {
  it('stats A:\\ to Z:\\ on every poll, and asks the helper only about letters that answered', async () => {
    world.put('E', CARD);
    world.put('C', FIXED_DISK);
    const lister = makeLister();
    await lister.list();
    expect(world.statted).toHaveLength(26);
    expect(world.statted[0]).toBe('A:\\');
    expect(world.statted[25]).toBe('Z:\\');
    expect(world.infos().toSorted()).toEqual(['C', 'E']);
  });

  it('asks the helper once for a letter whose dev has not changed', async () => {
    world.put('E', CARD);
    const lister = makeLister();
    await lister.list();
    await lister.list();
    await lister.list();
    expect(world.infos()).toEqual(['E']);
    expect(world.statted).toHaveLength(78);
  });

  it('returns the same description object while nothing changed, and a new one when the letter changes', async () => {
    world.put('E', CARD);
    const lister = makeLister();
    const [first] = await lister.list();
    const [again] = await lister.list();
    expect(again).toBe(first);
    world.put('E', SECOND);
    const [other] = await lister.list();
    expect(other).not.toBe(first);
  });

  it('describes a card from the helper reply: mount, serial, label, file system, size, removable, lower-case bus', async () => {
    world.put('E', { ...CARD, bus: 'USB' });
    expect(await makeLister().list()).toEqual([
      { mount: 'E:\\', serial: '1A2B3C4D', label: 'EOS_DIGITAL', fstype: 'exFAT', size: 64_000_000_000, removable: true, bus: 'usb', hasMedia: true },
    ]);
  });

  it('lists the letters in order', async () => {
    world.put('H', { ...CARD, serial: '00000008' });
    world.put('E', CARD);
    world.put('F', SECOND);
    expect(mounts(await makeLister().list())).toEqual(['E:\\', 'F:\\', 'H:\\']);
  });

  it('does not list an empty reader slot (the stat fails), and asks when the stat starts to succeed', async () => {
    world.put('F', { ...CARD, hasMedia: false });
    const lister = makeLister();
    expect(await lister.list()).toEqual([]);
    expect(world.infos()).toEqual([]);
    world.put('F', CARD);
    expect(mounts(await lister.list())).toEqual(['F:\\']);
    expect(world.infos()).toEqual(['F']);
  });

  it('does not remember an "empty" answer from the helper: the next poll asks again (the slot filled between the stat and the question)', async () => {
    world.put('F', CARD);
    world.beforeInfo = (letter) => {
      world.beforeInfo = undefined;
      world.put(letter, { ...CARD, hasMedia: false });
    };
    const lister = makeLister();
    // The stat sees the card, the helper then sees an empty slot.
    expect(await lister.list()).toEqual([]);
    world.put('F', CARD);
    expect(mounts(await lister.list())).toEqual(['F:\\']);
    expect(world.infos()).toEqual(['F', 'F']);
  });

  it('review focus 2: a second card in a slot whose letter never went away is a new description at once, in one poll', async () => {
    world.put('E', CARD);
    const lister = makeLister();
    const [old] = await lister.list();
    // The card is swapped: the letter stays, the stat never failed in between.
    world.put('E', SECOND);
    const [fresh] = await lister.list();
    expect([old?.serial, fresh?.serial]).toEqual(['1A2B3C4D', '5E6F7A8B']);
    expect(fresh?.label).toBe('SECOND');
    expect(world.infos()).toEqual(['E', 'E']);
  });

  it('a pulled card is not listed, and the same card put back is asked about again', async () => {
    world.put('E', CARD);
    const lister = makeLister();
    await lister.list();
    world.pull('E');
    expect(await lister.list()).toEqual([]);
    world.put('E', CARD);
    expect(mounts(await lister.list())).toEqual(['E:\\']);
    expect(world.infos()).toEqual(['E', 'E']);
  });
});

describe('what the lister leaves out', () => {
  it.each(['network', 'ramdisk', 'cdrom', 'unknown'])('never describes a %s drive, whatever its bus says, and asks about it once', async (driveType) => {
    world.put('Z', { ...CARD, driveType, bus: 'usb' });
    const lister = makeLister();
    expect(await lister.list()).toEqual([]);
    expect(await lister.list()).toEqual([]);
    expect(world.infos()).toEqual(['Z']);
  });

  it('describes a fixed disk, with its bus, for the source to judge', async () => {
    world.put('D', FIXED_DISK);
    expect(await makeLister().list()).toEqual([
      { mount: 'D:\\', serial: '4ECE2639CE261A2B', label: 'Data', fstype: 'NTFS', size: 1_000_000_000_000, removable: false, bus: 'sata', hasMedia: true },
    ]);
  });

  it('leaves out a volume whose reply it cannot read, says so once, and asks again only when the letter changes', async () => {
    world.put('E', { ...CARD, serial: 'XYZ' });
    const lister = makeLister();
    expect(await lister.list()).toEqual([]);
    expect(await lister.list()).toEqual([]);
    expect(world.infos()).toEqual(['E']);
    expect(log.filter((l) => l.includes('E:\\'))).toHaveLength(1);
    expect(log[0]).toContain('not offered as a card');
  });

  it('leaves out a volume whose serial does not match its stat (the card changed between the stat and the question), and asks again at the next change', async () => {
    world.put('E', CARD);
    // The helper describes another card than the stat saw.
    world.beforeInfo = (letter) => {
      world.beforeInfo = undefined;
      world.slots.set(letter, SECOND);
    };
    const lister = makeLister();
    // stat saw 1A2B3C4D; the helper answered 5E6F7A8B
    expect(await lister.list()).toEqual([]);
    expect(log.filter((l) => l.includes('does not match'))).toHaveLength(1);
    // The next poll's stat sees the new card's dev: a change, so it is asked, and now they agree.
    expect(mounts(await lister.list())).toEqual(['E:\\']);
  });

  it('does not list a volume the helper failed to identify, and does not remember the failure', async () => {
    world.put('E', CARD);
    world.commands.add('volume.info');
    let fail = true;
    const request = world.helper.request.bind(world.helper);
    const lister = listerFor('win32', {
      helper: () => ({ has: (c) => world.commands.has(c), request: (c, a, o) => (fail ? Promise.reject(new HelperError('HELPER_DIED', 'gone')) : request(c, a, o)) }),
      log: (l) => log.push(l),
      stat: world.stat,
      timer: timer.schedule,
    });
    expect(await lister?.list()).toEqual([]);
    expect(await lister?.list()).toEqual([]);
    expect(log.filter((l) => l.includes('could not be identified'))).toHaveLength(1);
    fail = false;
    expect(mounts((await lister?.list()) ?? [])).toEqual(['E:\\']);
  });
});

describe('a letter whose stat never answers (a dead network drive)', () => {
  it('answers the poll within the bound and still lists the other letters', async () => {
    world.put('E', CARD);
    world.hang('Q');
    const lister = makeLister();
    const poll = lister.list();
    // Every root was asked at once; the one that hangs is given up on when the timer fires.
    // Every letter that can answer has answered (its timer is cancelled); only the hung one is left to give up on.
    await vi.waitFor(() => expect(timer.size).toBe(1));
    timer.fire();
    expect(mounts(await poll)).toEqual(['E:\\']);
    expect(log.some((l) => l.includes('did not answer'))).toBe(false);
    expect(mounts(await lister.list())).toEqual(['E:\\']);
    expect(log.some((l) => l.includes('Q:\\') && l.includes('did not answer'))).toBe(true);
  });

  it('D94: a stat that answers after its timer ran out leaves no line at all, once the next poll finds it settled', async () => {
    world.put('E', CARD);
    world.hang('E');
    const lister = makeLister();
    const first = lister.list();
    await vi.waitFor(() => expect(timer.size).toBe(1));
    timer.fire();
    await first;
    world.release('E');
    await new Promise((resolve) => setImmediate(resolve));
    expect(mounts(await lister.list())).toEqual(['E:\\']);
    expect(log.filter((l) => l.includes('did not answer'))).toEqual([]);
  });

  it('is not a card while it hangs, is not stat\'d a second time while the first stat is open, and is tried again once that has settled', async () => {
    world.put('E', CARD);
    world.hang('Q');
    const lister = makeLister();
    const first = lister.list();
    // Every letter that can answer has answered (its timer is cancelled); only the hung one is left to give up on.
    await vi.waitFor(() => expect(timer.size).toBe(1));
    timer.fire();
    await first;
    const askedAbout = (): number => world.statted.filter((r) => r === 'Q:\\').length;
    expect(askedAbout()).toBe(1);
    // The next polls answer at once, without a timer and without a second stat of Q.
    expect(mounts(await lister.list())).toEqual(['E:\\']);
    expect(mounts(await lister.list())).toEqual(['E:\\']);
    expect(askedAbout()).toBe(1);
    // The hung stat fails at last; the letter is tried again at the next poll.
    world.release('Q');
    await Promise.resolve();
    world.put('Q', { ...CARD, serial: '00000051' });
    expect(mounts(await lister.list())).toEqual(['E:\\', 'Q:\\']);
    expect(askedAbout()).toBe(2);
  });

  it('says once that the letter did not answer, not on every poll', async () => {
    world.hang('Q');
    const lister = makeLister();
    const first = lister.list();
    // Every letter that can answer has answered (its timer is cancelled); only the hung one is left to give up on.
    await vi.waitFor(() => expect(timer.size).toBe(1));
    timer.fire();
    await first;
    expect(log.filter((l) => l.includes('Q:\\'))).toHaveLength(0);
    await lister.list();
    await lister.list();
    await lister.list();
    expect(log.filter((l) => l.includes('Q:\\'))).toHaveLength(1);
  });

  it('cancels the timers of the letters that answered: nothing is left scheduled after a poll', async () => {
    world.put('E', CARD);
    await makeLister().list();
    expect(timer.size).toBe(0);
  });
});

describe('readInfo', () => {
  const read = (extra: Record<string, unknown>) => readInfo({ ...CARD, ...extra }, 'E:\\');

  it('reads a card', () => {
    expect(read({})).toMatchObject({ kind: 'volume', info: { removable: true, bus: 'usb', serial: '1A2B3C4D' } });
  });

  it('upper-cases a serial and lower-cases a bus', () => {
    expect(read({ serial: '1a2b3c4d', bus: 'SD' })).toMatchObject({ info: { serial: '1A2B3C4D', bus: 'sd' } });
  });

  it('keeps a 16-digit NTFS serial whole, and serialBits changes nothing', () => {
    expect(read({ serial: '4ECE2639CE261A2B' })).toMatchObject({ info: { serial: '4ECE2639CE261A2B' } });
    expect(read({ serial: 'CE261A2B', serialBits: 32 })).toMatchObject({ info: { serial: 'CE261A2B' } });
  });

  it('reads absent fields as absent, and an empty label as no label', () => {
    expect(read({ label: '', serial: null, size: null, fstype: null, bus: null })).toEqual({
      kind: 'volume',
      info: { mount: 'E:\\', removable: true, hasMedia: true },
    });
  });

  it.each([
    ['hasMedia false', { hasMedia: false }, 'empty'],
    ['a network drive', { driveType: 'network' }, 'excluded'],
    ['an unknown drive type name', { driveType: 'floppy' }, 'bad'],
    ['no drive type', { driveType: undefined }, 'bad'],
    ['a serial of 7 digits', { serial: '1234567' }, 'bad'],
    ['a serial of 12 digits', { serial: '1234567890AB' }, 'bad'],
    ['a serial that is a number', { serial: 12_345_678 }, 'bad'],
    ['a negative size', { size: -1 }, 'bad'],
    ['a size that is text', { size: '64' }, 'bad'],
    ['a bus that is a number', { bus: 5 }, 'bad'],
    ['hasMedia that is text', { hasMedia: 'yes' }, 'bad'],
  ])('%s is %s', (_name, extra, kind) => {
    expect(read(extra).kind).toBe(kind);
  });

  it('is bad for a reply that is not an object', () => {
    expect(readInfo(null, 'E:\\').kind).toBe('bad');
    expect(readInfo('x', 'E:\\').kind).toBe('bad');
  });
});

describe('letterOfRoot', () => {
  it('names the letter of a drive root, in any case, and nothing else', () => {
    expect(letterOfRoot('E:\\')).toBe('E');
    expect(letterOfRoot('e:\\')).toBe('E');
    for (const other of ['E:', 'E:\\DCIM', '\\\\nas\\share\\', '/media/x', 'EE:\\', '']) expect(letterOfRoot(other), other).toBeUndefined();
  });
});

describe('eject', () => {
  async function listed(reply: InfoReply = CARD, letter = 'E'): Promise<{ lister: VolumeLister; card: VolumeInfo }> {
    world.put(letter, reply);
    const lister = makeLister();
    const card = (await lister.list()).find((v) => v.mount === `${letter}:\\`);
    if (card === undefined) throw new Error('the card was not listed');
    return { lister, card };
  }

  it('sends one volume.eject for the letter of the card, with a request timeout below the manager\'s deadline, and answers ejected', async () => {
    const { lister, card } = await listed();
    expect(await lister.eject?.('E:\\', card)).toEqual({ ejected: true });
    expect(world.requests.filter((r) => r.cmd === 'volume.eject')).toEqual([{ cmd: 'volume.eject', letter: 'E', timeoutMs: EJECT_REQUEST_TIMEOUT_MS }]);
    expect(EJECT_BUDGET_MS).toBeLessThan(EJECT_DEADLINE_MS);
  });

  it.each([
    ['IN_USE', EJECT_IN_USE_MESSAGE],
    ['ACCESS_DENIED', EJECT_ACCESS_DENIED_MESSAGE],
    ['REFUSED', EJECT_REFUSED_MESSAGE],
    ['FAILED', EJECT_FAILED_MESSAGE],
    ['TIMEOUT', EJECT_NO_ANSWER_MESSAGE],
    ['HELPER_DIED', EJECT_NO_ANSWER_MESSAGE],
    ['HELPER_UNAVAILABLE', EJECT_NO_ANSWER_MESSAGE],
    ['BAD_REQUEST', EJECT_NO_ANSWER_MESSAGE],
    ['SOMETHING_NEW', EJECT_NO_ANSWER_MESSAGE],
  ])('%s is a refusal with its own message, never a safe card', async (code, message) => {
    const { lister, card } = await listed();
    world.ejectRefusals.set('E', { code });
    expect(await lister.eject?.('E:\\', card)).toEqual({ ejected: false, reason: 'in_use', message });
  });

  it('says what to do in every refusal of its own', () => {
    for (const message of [EJECT_ACCESS_DENIED_MESSAGE, EJECT_REFUSED_MESSAGE, EJECT_FAILED_MESSAGE, EJECT_NO_ANSWER_MESSAGE, EJECT_STILL_THERE_MESSAGE]) {
      expect(message).toContain('Eject it in Windows before removing it.');
    }
    expect(EJECT_ACCESS_DENIED_MESSAGE).toBe('Windows did not let AIM eject this card. Eject it in Windows before removing it.');
  });

  it('a request that throws something that is not a helper error is a refusal too', async () => {
    const { lister, card } = await listed();
    world.ejectRefusals.set('E', {
      code: 'unused',
      effect: () => {
        throw new Error('pipe broke');
      },
    });
    expect(await lister.eject?.('E:\\', card)).toEqual({ ejected: false, reason: 'in_use', message: EJECT_NO_ANSWER_MESSAGE });
  });

  it('NOT_FOUND is ejected only when our own stat finds no volume', async () => {
    const { lister, card } = await listed();
    world.ejectRefusals.set('E', { code: 'NOT_FOUND' });
    // The letter is gone for the helper but the stat still answers (the stat's dev is unchanged): not proven.
    expect(await lister.eject?.('E:\\', card)).toEqual({ ejected: false, reason: 'in_use', message: EJECT_STILL_THERE_MESSAGE });
  });

  it('NOT_FOUND with a stat that then fails (the letter is gone, or has no media) is ejected', async () => {
    const { lister, card } = await listed();
    // The letter went away between our check and the helper's answer.
    world.ejectRefusals.set('E', { code: 'NOT_FOUND', effect: () => world.pull('E') });
    expect(await lister.eject?.('E:\\', card)).toEqual({ ejected: true });
  });

  it('NOT_FOUND with a stat that does not answer in time is not proof either', async () => {
    const { lister, card } = await listed();
    world.ejectRefusals.set('E', { code: 'NOT_FOUND', effect: () => world.hang('E') });
    const result = lister.eject?.('E:\\', card);
    await vi.waitFor(() => expect(world.statted.filter((r) => r === 'E:\\')).toHaveLength(3));
    timer.fire();
    expect(await result).toEqual({ ejected: false, reason: 'in_use', message: EJECT_STILL_THERE_MESSAGE });
  });

  it('review focus 2: a card swapped in the slot since the last poll is never ejected under the old card: nothing is sent', async () => {
    const { lister, card } = await listed();
    world.put('E', SECOND);
    // The lister has not polled again; the eject re-checks the stat first.
    expect(await lister.eject?.('E:\\', card)).toEqual({ ejected: false, reason: 'in_use', message: EJECT_CHANGED_MESSAGE });
    expect(world.ejects()).toEqual([]);
  });

  it('a card swapped and polled again meanwhile is not ejected under the old description either', async () => {
    const { lister, card } = await listed();
    world.put('E', SECOND);
    await lister.list();
    expect(await lister.eject?.('E:\\', card)).toMatchObject({ ejected: false, reason: 'in_use', message: EJECT_CHANGED_MESSAGE });
    expect(world.ejects()).toEqual([]);
  });

  it('a card that left the slot is not ejected: nothing is sent', async () => {
    const { lister, card } = await listed();
    world.pull('E');
    expect(await lister.eject?.('E:\\', card)).toMatchObject({ ejected: false, reason: 'in_use', message: EJECT_CHANGED_MESSAGE });
    expect(world.ejects()).toEqual([]);
  });

  it('a stat that does not answer before the eject is no proof the card is still there: nothing is sent', async () => {
    const { lister, card } = await listed();
    world.hang('E');
    const result = lister.eject?.('E:\\', card);
    // Every letter that can answer has answered (its timer is cancelled); only the hung one is left to give up on.
    await vi.waitFor(() => expect(timer.size).toBe(1));
    timer.fire();
    expect(await result).toEqual({ ejected: false, reason: 'in_use', message: EJECT_NO_ANSWER_MESSAGE });
    expect(world.ejects()).toEqual([]);
  });

  it('a mount that is not a drive root is refused and nothing is sent', async () => {
    const { lister, card } = await listed();
    expect(await lister.eject?.('E:\\DCIM', card)).toMatchObject({ ejected: false, reason: 'in_use' });
    expect(world.ejects()).toEqual([]);
  });

  it('R1119: without a running helper, or with one that has no volume.eject, is a refusal that says what to do, never unsupported, and sends nothing', async () => {
    const { lister, card } = await listed();
    const refusal = { ejected: false, reason: 'in_use', message: EJECT_NO_HELPER_MESSAGE };
    world.commands.delete('volume.eject');
    expect(await lister.eject?.('E:\\', card)).toEqual(refusal);
    world.commands.add('volume.eject');
    helperUp = false;
    expect(await lister.eject?.('E:\\', card)).toEqual(refusal);
    expect(world.ejects()).toEqual([]);
    expect(EJECT_NO_HELPER_MESSAGE).toMatch(/Eject it in Windows before removing it\.$/);
  });

  it('R1119: a helper that goes away while the identity check runs gets no eject: it is asked only if it is running NOW, and nothing waits for a restart', async () => {
    const { lister, card } = await listed();
    world.onStat = () => {
      helperUp = false;
    };
    expect(await lister.eject?.('E:\\', card)).toEqual({ ejected: false, reason: 'in_use', message: EJECT_NO_HELPER_MESSAGE });
    expect(world.ejects()).toEqual([]);
  });

  it('R1119 minor 2: the whole eject is one budget: identity stat 2 s, request the rest less the confirming stat, and the sum is inside the manager\'s 15 s with margin', async () => {
    expect(EJECT_STAT_TIMEOUT_MS + EJECT_REQUEST_TIMEOUT_MS).toBeLessThanOrEqual(EJECT_BUDGET_MS);
    expect(EJECT_BUDGET_MS).toBeLessThanOrEqual(EJECT_DEADLINE_MS - 3000);
    expect(EJECT_REQUEST_TIMEOUT_MS).toBeGreaterThanOrEqual(EJECT_MIN_REQUEST_MS);
    const { lister, card } = await listed();
    timer.delays.length = 0;
    // The identity check spends 1.5 s of the budget: the request gets what is left, less the stat that may follow it.
    world.onStat = () => {
      clock += 1500;
    };
    await lister.eject?.('E:\\', card);
    expect(timer.delays).toEqual([EJECT_STAT_TIMEOUT_MS]);
    expect(world.requests.filter((r) => r.cmd === 'volume.eject').map((r) => r.timeoutMs)).toEqual([EJECT_BUDGET_MS - 1500 - EJECT_STAT_TIMEOUT_MS]);
  });

  it('R1119 minor 2: the confirming stat after NOT_FOUND is bounded by the same 2 s, so the worst case is stat + request + stat inside the budget', async () => {
    const { lister, card } = await listed();
    timer.delays.length = 0;
    world.ejectRefusals.set('E', { code: 'NOT_FOUND', effect: () => world.pull('E') });
    expect(await lister.eject?.('E:\\', card)).toEqual({ ejected: true });
    expect(timer.delays).toEqual([EJECT_STAT_TIMEOUT_MS, EJECT_STAT_TIMEOUT_MS]);
  });

  it('R1119 minor 2: when too little of the budget is left for the helper to finish, nothing is sent (a late ok after the manager gave up cannot happen)', async () => {
    const { lister, card } = await listed();
    world.onStat = () => {
      clock += EJECT_BUDGET_MS - EJECT_STAT_TIMEOUT_MS - EJECT_MIN_REQUEST_MS + 1;
    };
    expect(await lister.eject?.('E:\\', card)).toEqual({ ejected: false, reason: 'in_use', message: EJECT_NO_ANSWER_MESSAGE });
    expect(world.ejects()).toEqual([]);
  });

  it('R1119 minor 2: the identity check of an eject gives up after 2 s, not the poll\'s 5 s', async () => {
    const { lister, card } = await listed();
    world.hang('E');
    timer.delays.length = 0;
    const result = lister.eject?.('E:\\', card);
    await Promise.resolve();
    expect(timer.delays).toEqual([EJECT_STAT_TIMEOUT_MS]);
    timer.fire();
    expect(await result).toMatchObject({ ejected: false, reason: 'in_use' });
  });

  /** A lister whose stat of `E:\` throws at once while `throwing` is set (an injected stat; the real one never does), the others as the world answers. */
  function throwingLister(state: { throwing: boolean; calls: number }): VolumeLister {
    const lister = listerFor('win32', {
      helper: () => world.helper,
      log: (l) => log.push(l),
      timer: timer.schedule,
      now: () => clock,
      stat: (root) => {
        if (root === 'E:\\' && state.throwing) {
          state.calls += 1;
          throw new Error('sync boom');
        }
        return world.stat(root);
      },
    });
    if (lister === undefined) throw new Error('win32 has a lister');
    return lister;
  }

  it('a stat that returns a plain value instead of a promise answers, and does not leave the letter outstanding', async () => {
    world.put('E', CARD);
    const lister = listerFor('win32', {
      helper: () => world.helper,
      log: (l) => log.push(l),
      timer: timer.schedule,
      stat: ((root: string) => (root === 'E:\\' ? { dev: devOf(CARD) } : world.stat(root))) as unknown as (root: string) => Promise<{ dev: number }>,
    });
    expect(mounts((await lister?.list()) ?? [])).toEqual(['E:\\']);
    expect(mounts((await lister?.list()) ?? [])).toEqual(['E:\\']);
    expect(log.filter((l) => l.includes('did not answer'))).toEqual([]);
  });

  it('R1119 minor 3: a stat that throws synchronously leaves nothing outstanding and is tried again at the next poll', async () => {
    world.put('E', CARD);
    const state = { throwing: true, calls: 0 };
    const lister = throwingLister(state);
    expect(await lister.list()).toEqual([]);
    expect(await lister.list()).toEqual([]);
    expect(state.calls).toBe(2);
    expect(log.filter((l) => l.includes('did not answer'))).toEqual([]);
    state.throwing = false;
    expect(mounts(await lister.list())).toEqual(['E:\\']);
  });

  it('a stat that throws synchronously is UNKNOWN, never proof that the card is gone: an identified card is kept for that poll, a new one is not admitted', async () => {
    world.put('E', CARD);
    const state = { throwing: false, calls: 0 };
    const lister = throwingLister(state);
    const [card] = await lister.list();
    state.throwing = true;
    expect((await lister.list())[0]).toBe(card);
    expect(log.filter((l) => l.includes('E:\\') && l.includes('boom'))).toHaveLength(1);
    // a card in another letter whose stat is fine is still admitted; the throwing letter admits nothing new
    const other = throwingLister({ throwing: true, calls: 0 });
    world.put('F', SECOND);
    expect(mounts(await other.list())).toEqual(['F:\\']);
  });

  it('the once-only line of a throw is said again when the letter has recovered in between', async () => {
    world.put('E', CARD);
    const state = { throwing: true, calls: 0 };
    const lister = throwingLister(state);
    const said = (): number => log.filter((l) => l.includes('failed unexpectedly')).length;
    await lister.list();
    await lister.list();
    expect(said()).toBe(1);
    state.throwing = false;
    await lister.list();
    state.throwing = true;
    await lister.list();
    expect(said()).toBe(2);
  });

  it('the once-only lines of a timeout and of a throw clear each other and clear when the letter answers', async () => {
    world.put('E', CARD);
    const state = { throwing: false, calls: 0 };
    const lister = throwingLister(state);
    await lister.list();
    const count = (what: string): number => log.filter((l) => l.includes('E:\\') && l.includes(what)).length;
    const hungPoll = async (): Promise<void> => {
      world.hang('E');
      const poll = lister.list();
      await vi.waitFor(() => expect(timer.size).toBe(1));
      timer.fire();
      await poll;
      await lister.list(); // the stat is still open: this poll says it
      world.release('E');
      await new Promise((resolve) => setImmediate(resolve));
    };
    await hungPoll();
    expect([count('did not answer'), count('failed unexpectedly')]).toEqual([1, 0]);
    state.throwing = true;
    await lister.list();
    expect([count('did not answer'), count('failed unexpectedly')]).toEqual([1, 1]);
    state.throwing = false;
    await hungPoll();
    expect([count('did not answer'), count('failed unexpectedly')]).toEqual([2, 1]);
    state.throwing = true;
    await lister.list();
    expect([count('did not answer'), count('failed unexpectedly')]).toEqual([2, 2]);
  });

  it('a stat that throws synchronously when the eject confirms a NOT_FOUND is a refusal, never ejected: true', async () => {
    world.put('E', CARD);
    const state = { throwing: false, calls: 0 };
    const lister = throwingLister(state);
    const [card] = await lister.list();
    world.ejectRefusals.set('E', {
      code: 'NOT_FOUND',
      effect: () => {
        state.throwing = true;
      },
    });
    expect(await lister.eject?.('E:\\', card)).toEqual({ ejected: false, reason: 'in_use', message: EJECT_STILL_THERE_MESSAGE });
  });

  it('a stat that throws synchronously at the eject\'s identity check refuses and sends nothing', async () => {
    world.put('E', CARD);
    const state = { throwing: false, calls: 0 };
    const lister = throwingLister(state);
    const [card] = await lister.list();
    state.throwing = true;
    expect(await lister.eject?.('E:\\', card)).toEqual({ ejected: false, reason: 'in_use', message: EJECT_NO_ANSWER_MESSAGE });
    expect(world.ejects()).toEqual([]);
  });

  it('after an ok eject of a reader slot the next poll lists nothing at that letter, and a new card in it is listed', async () => {
    const { lister, card } = await listed();
    expect(await lister.eject?.('E:\\', card)).toEqual({ ejected: true });
    expect(await lister.list()).toEqual([]);
    expect(await lister.list()).toEqual([]);
    world.put('E', SECOND);
    const [fresh] = await lister.list();
    expect(fresh?.serial).toBe('5E6F7A8B');
  });

  it('after an ok eject of a USB stick (the letter is gone) the next poll lists nothing, and the same stick put back is listed again', async () => {
    world.emptySlotAfterEject = false;
    const { lister, card } = await listed();
    expect(await lister.eject?.('E:\\', card)).toEqual({ ejected: true });
    expect(await lister.list()).toEqual([]);
    world.put('E', CARD);
    expect(mounts(await lister.list())).toEqual(['E:\\']);
  });

  it('a refused eject leaves the card listed as it was', async () => {
    const { lister, card } = await listed();
    world.ejectRefusals.set('E', { code: 'IN_USE' });
    await lister.eject?.('E:\\', card);
    const [still] = await lister.list();
    expect(still).toBe(card);
  });

  it('devOf is the low 32 bits of the serial (the pretend stat and the real one agree)', () => {
    expect(devOf(CARD)).toBe(0x1a2b3c4d);
    expect(devOf(FIXED_DISK)).toBe(0xce261a2b);
  });
});
