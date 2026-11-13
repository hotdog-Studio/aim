// The Windows volume lister (Task 193, design 6.1, 6.2). CARD SAFETY: nothing here writes, renames, deletes or locks anything. Each poll
// `stat`s the root of every drive letter (bounded, never twice at once for one letter); only when a letter's answer changes does it ask the
// device helper, whose `volume.info` uses queries only. The one request that touches a volume is `volume.eject`, sent by `eject` alone.
import fs from 'node:fs';
import path from 'node:path';
import { EJECT_IN_USE_MESSAGE } from '@aim/core/plugins';
import type { EjectResult } from '@aim/core/plugins';
import { messageOf } from '../errors.ts';
import { ROOT_STAT_TIMEOUT_MS, boundedStat } from '../fsutil.ts';
import { HelperError } from '../win-helper.ts';
import type { VolumeHelper, VolumeInfo, VolumeLister, VolumeListerDeps, VolumeStanding } from './volume-lister.ts';

const LETTERS = Array.from({ length: 26 }, (_, i) => String.fromCodePoint(65 + i));
const SEP = path.win32.sep;

/** How long `volume.info` may take (a card reader that has to spin up is slow to answer once). */
export const INFO_TIMEOUT_MS = 5000;

/**
 * How long `volume.eject` may take. The helper's own work is a 2 s lock window and up to 3 s of verification; the device manager gives up on
 * `Source.eject` after `EJECT_DEADLINE_MS` (15 s), so this stays below it: the request ends first and the answer is a refusal, not a deadline.
 */
export const EJECT_REQUEST_TIMEOUT_MS = 12_000;

export const EJECT_ACCESS_DENIED_MESSAGE = 'Windows did not let AIM eject this card. Eject it in Windows before removing it.';
export const EJECT_REFUSED_MESSAGE = 'AIM does not eject this drive. Eject it in Windows before removing it.';
export const EJECT_FAILED_MESSAGE = 'Windows could not eject this card. Eject it in Windows before removing it.';
export const EJECT_NO_ANSWER_MESSAGE = 'Windows did not answer the eject. Eject it in Windows before removing it.';
export const EJECT_STILL_THERE_MESSAGE = 'Windows still shows this drive. Eject it in Windows before removing it.';
export const EJECT_CHANGED_MESSAGE = 'The card in this slot has changed. Check it, then press Unmount again.';
export const EJECT_UNSUPPORTED_MESSAGE = 'AIM cannot eject cards here. Eject it in Windows before removing it.';
export const EJECT_UNKNOWN_CARD_MESSAGE = 'AIM no longer lists this card. Eject it in Windows before removing it.';

/** Drive types that are never cards, whatever their bus says. */
const NEVER_CARDS = new Set(['network', 'ramdisk', 'cdrom', 'unknown']);
const DRIVE_TYPES = new Set(['removable', 'fixed', ...NEVER_CARDS]);
const SERIAL = /^(?:[0-9A-F]{8}|[0-9A-F]{16})$/;

/** What a stat of a letter's root said. */
type Probe = { kind: 'dev'; dev: number } | { kind: 'none' } | { kind: 'timeout' };

/** The helper's `volume.info` reply read for the lister: a volume, "no media", "never a card", or unreadable. */
type Reading = { kind: 'volume'; info: VolumeInfo } | { kind: 'empty' } | { kind: 'excluded' } | { kind: 'bad'; why: string };

/** What the lister remembers of a letter: the `dev` its stat gave when it was asked, and the answer (undefined: not a card candidate). */
interface Remembered {
  dev: number;
  info: VolumeInfo | undefined;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A reply field that is text or absent: the text, undefined when null/absent, null when it is something else. */
function text(v: unknown): string | undefined | null {
  if (v === null || v === undefined) return undefined;
  return typeof v === 'string' ? v : null;
}

/** `E:\` for `E`. */
const rootOfLetter = (letter: string): string => `${letter}:${SEP}`;

/** The upper-case letter of a root such as `E:\`, undefined for anything else (a path inside the card, a share). */
export function letterOfRoot(mount: string): string | undefined {
  const match = /^([A-Za-z]):\\$/.exec(mount);
  return match === null ? undefined : match[1]!.toUpperCase();
}

/** A reply's serial: upper-case hex of 8 or 16 digits, undefined when absent, null when it is anything else. */
function serialOf(v: unknown): string | undefined | null {
  if (v === null || v === undefined) return undefined;
  const upper = typeof v === 'string' ? v.toUpperCase() : '';
  return SERIAL.test(upper) ? upper : null;
}

/** A reply's size in bytes: undefined when absent, null when it is not a non-negative number. */
function sizeOf(v: unknown): number | undefined | null {
  if (v === null || v === undefined) return undefined;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

/** `volume.info`'s reply as the lister uses it. `mount` is the letter's root. */
export function readInfo(reply: unknown, mount: string): Reading {
  if (!isRecord(reply)) return { kind: 'bad', why: 'the reply is not an object' };
  if (reply.hasMedia === false) return { kind: 'empty' };
  if (reply.hasMedia !== true) return { kind: 'bad', why: 'hasMedia is not a boolean' };
  const driveType = typeof reply.driveType === 'string' ? reply.driveType : '';
  if (!DRIVE_TYPES.has(driveType)) return { kind: 'bad', why: `unknown drive type ${JSON.stringify(reply.driveType)}` };
  if (NEVER_CARDS.has(driveType)) return { kind: 'excluded' };
  const [bus, fstype, label] = [text(reply.bus), text(reply.fstype), text(reply.label)];
  if (bus === null || fstype === null || label === null) return { kind: 'bad', why: 'bus, fstype or label is not text' };
  const serial = serialOf(reply.serial);
  if (serial === null) return { kind: 'bad', why: `serial ${JSON.stringify(reply.serial)} is not 8 or 16 hex digits` };
  const size = sizeOf(reply.size);
  if (size === null) return { kind: 'bad', why: 'size is not a number' };
  const info: VolumeInfo = {
    mount,
    removable: driveType === 'removable',
    hasMedia: true,
    ...(serial === undefined ? {} : { serial }),
    ...(label === undefined || label === '' ? {} : { label }),
    ...(fstype === undefined ? {} : { fstype }),
    ...(size === undefined ? {} : { size }),
    ...(bus === undefined ? {} : { bus: bus.toLowerCase() }),
  };
  return { kind: 'volume', info };
}

const codeOf = (e: unknown): string | undefined => (e instanceof HelperError ? e.code : undefined);

const refused = (message: string): EjectResult => ({ ejected: false, reason: 'in_use', message });

/** What a helper refusal of `volume.eject` says to the user. */
function refusalOf(code: string | undefined): EjectResult {
  switch (code) {
    case 'IN_USE':
      return refused(EJECT_IN_USE_MESSAGE);
    case 'ACCESS_DENIED':
      return refused(EJECT_ACCESS_DENIED_MESSAGE);
    case 'REFUSED':
      return refused(EJECT_REFUSED_MESSAGE);
    case 'FAILED':
      return refused(EJECT_FAILED_MESSAGE);
    default:
      // TIMEOUT, HELPER_DIED, HELPER_UNAVAILABLE, BAD_REQUEST, anything unknown: never "safe".
      return refused(EJECT_NO_ANSWER_MESSAGE);
  }
}

class WindowsLister implements VolumeLister {
  private readonly remembered = new Map<string, Remembered>();
  /** The letters whose stat has not settled yet: a stat that timed out is not asked again until it has. */
  private readonly statting = new Set<string>();
  /** The problems already logged, so a poll every few seconds says each once. */
  private readonly said = new Set<string>();
  private readonly deps: VolumeListerDeps;
  private readonly stat: (root: string) => Promise<{ dev: number }>;

  constructor(deps: VolumeListerDeps) {
    this.deps = deps;
    this.stat = deps.stat ?? ((root) => fs.promises.stat(root));
  }

  async list(): Promise<VolumeInfo[]> {
    // The helper is needed to IDENTIFY a volume, not to keep one (R1118 A): without it a card already identified stays listed while its
    // root still answers with the same dev, and a new or changed volume waits, unlisted, until the helper is back (R1115: no guess from stat alone).
    const running = this.deps.helper();
    const helper = running?.has('volume.info') === true ? running : undefined;
    const found = await Promise.all(LETTERS.map((letter) => this.refresh(letter, helper)));
    return found.filter((info): info is VolumeInfo => info !== undefined);
  }

  async confirm(mount: string, listed: VolumeInfo): Promise<VolumeStanding> {
    const letter = letterOfRoot(mount);
    if (letter === undefined) return 'changed';
    const probe = await this.probe(letter);
    if (probe.kind === 'timeout') return 'unknown';
    if (probe.kind === 'none') return 'changed';
    const known = this.remembered.get(letter);
    return known?.dev === probe.dev && known.info === listed ? 'same' : 'changed';
  }

  async eject(mount: string, listed?: VolumeInfo): Promise<EjectResult> {
    const helper = this.deps.helper();
    if (helper === undefined || !helper.has('volume.eject')) return { ejected: false, reason: 'unsupported', message: EJECT_UNSUPPORTED_MESSAGE };
    const letter = letterOfRoot(mount);
    if (letter === undefined) return refused(EJECT_UNKNOWN_CARD_MESSAGE);
    // The slot must still hold the card the user pressed Unmount on: a card swapped since the last poll is never ejected under the old id.
    const standing = await this.standing(letter, mount, listed);
    if (standing !== 'same') return refused(standing === 'unknown' ? EJECT_NO_ANSWER_MESSAGE : EJECT_CHANGED_MESSAGE);
    try {
      await helper.request('volume.eject', { letter }, { timeoutMs: EJECT_REQUEST_TIMEOUT_MS });
    } catch (e) {
      const code = codeOf(e);
      if (code === 'NOT_FOUND') return this.afterNotFound(letter);
      this.deps.log(`volumes: eject of ${mount} was refused (${code ?? messageOf(e)})`);
      return refusalOf(code);
    }
    this.remembered.delete(letter);
    return { ejected: true };
  }

  /** `confirm`, for a caller that has no listed volume to compare: only the `dev` must be unchanged. */
  private async standing(letter: string, mount: string, listed: VolumeInfo | undefined): Promise<VolumeStanding> {
    if (listed !== undefined) return this.confirm(mount, listed);
    const probe = await this.probe(letter);
    if (probe.kind === 'timeout') return 'unknown';
    return probe.kind === 'dev' && this.remembered.get(letter)?.dev === probe.dev ? 'same' : 'changed';
  }

  /** The helper says the letter is gone: it is ejected only if our own stat agrees (no volume, or no media in it). */
  private async afterNotFound(letter: string): Promise<EjectResult> {
    const probe = await this.probe(letter);
    if (probe.kind !== 'none') return refused(EJECT_STILL_THERE_MESSAGE);
    this.remembered.delete(letter);
    return { ejected: true };
  }

  private async refresh(letter: string, helper: VolumeHelper | undefined): Promise<VolumeInfo | undefined> {
    const probe = await this.probe(letter);
    // Unknown is not gone (R1118 B): a stat that timed out keeps a card already identified for this poll, and admits none.
    if (probe.kind === 'timeout') return this.remembered.get(letter)?.info;
    if (probe.kind === 'none') {
      // No media, no letter: not a card now, and asked again when the root answers.
      this.remembered.delete(letter);
      return undefined;
    }
    const known = this.remembered.get(letter);
    if (known?.dev === probe.dev) return known.info;
    this.remembered.delete(letter);
    return helper === undefined ? undefined : this.ask(letter, probe.dev, helper);
  }

  private async ask(letter: string, dev: number, helper: VolumeHelper): Promise<VolumeInfo | undefined> {
    const mount = rootOfLetter(letter);
    let reading: Reading;
    try {
      reading = readInfo(await helper.request('volume.info', { letter }, { timeoutMs: INFO_TIMEOUT_MS }), mount);
    } catch (e) {
      // Not remembered: the helper may be restarting; the letter is asked again at the next poll.
      this.say(`${mount}:${dev}:${codeOf(e) ?? 'error'}`, `volumes: ${mount} could not be identified (${messageOf(e)}); it is not offered as a card`);
      return undefined;
    }
    if (reading.kind === 'empty') return undefined; // the slot emptied between the stat and the question: asked again next poll
    if (reading.kind === 'bad') {
      this.remember(letter, dev, undefined);
      this.say(`${mount}:${dev}:bad`, `volumes: ${mount} was not understood (${reading.why}); it is not offered as a card`);
      return undefined;
    }
    if (reading.kind === 'excluded') {
      this.remember(letter, dev, undefined);
      return undefined;
    }
    const { info } = reading;
    // The stat's `dev` is the low 32 bits of the serial. A mismatch means the card changed between the stat and the question (or the
    // two do not describe one volume): not a card now, asked again as soon as the stat settles on something.
    if (info.serial !== undefined && Number.parseInt(info.serial.slice(-8), 16) !== dev) {
      this.remember(letter, dev, undefined);
      this.say(`${mount}:${dev}:serial`, `volumes: the serial of ${mount} does not match its stat; it is not offered as a card until the next change`);
      return undefined;
    }
    this.remember(letter, dev, info);
    return info;
  }

  private remember(letter: string, dev: number, info: VolumeInfo | undefined): void {
    this.remembered.set(letter, { dev, info });
  }

  /** The root of `letter` stat'd within the bound, and never while an earlier stat of it is still open. */
  private async probe(letter: string): Promise<Probe> {
    if (this.statting.has(letter)) return { kind: 'timeout' };
    const root = rootOfLetter(letter);
    const tracked = (r: string): Promise<{ dev: number }> => {
      this.statting.add(letter);
      const open = this.stat(r);
      const settled = (): void => {
        this.statting.delete(letter);
      };
      open.then(settled, settled);
      return open;
    };
    const outcome = await boundedStat(root, tracked, this.deps.statTimeoutMs ?? ROOT_STAT_TIMEOUT_MS, this.deps.timer);
    if (outcome.kind === 'timeout') {
      this.say(`${root}:timeout`, `volumes: ${root} did not answer a stat in time; a card already identified there stays listed, nothing new is admitted until it answers`);
      return { kind: 'timeout' };
    }
    this.said.delete(`${root}:timeout`);
    return outcome.kind === 'answered' ? { kind: 'dev', dev: Number(outcome.value.dev) } : { kind: 'none' };
  }

  private say(key: string, line: string): void {
    if (this.said.has(key)) return;
    this.said.add(key);
    this.deps.log(line);
  }
}

/** The Windows lister over the device helper. */
export function windowsLister(deps: VolumeListerDeps): VolumeLister {
  return new WindowsLister(deps);
}
