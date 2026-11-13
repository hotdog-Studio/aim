// A pretend Windows machine for the card reader tests (Task 193): drive letters with volumes in them, a stat that answers from them (the
// `dev` of a volume is the low 32 bits of its serial, as on Windows), and a device helper that answers `volume.info` and `volume.eject` from
// them. Every test using it runs on every platform: nothing here touches a real volume.
import { HelperError } from '../../src/win-helper.ts';
import type { RequestOptions } from '../../src/win-helper.ts';
import type { VolumeHelper } from '../../src/sources/volume-lister.ts';

/** The helper's `volume.info` reply body. */
export interface InfoReply {
  driveType: string;
  bus: string | null;
  fstype: string | null;
  label: string | null;
  serial: string | null;
  size: number | null;
  hasMedia: boolean;
  serialBits?: number;
}

/** An exFAT card on a USB reader. */
export const CARD: InfoReply = { driveType: 'removable', bus: 'usb', fstype: 'exFAT', label: 'EOS_DIGITAL', serial: '1A2B3C4D', size: 64_000_000_000, hasMedia: true };
/** An internal fixed disk on SATA: never a card. */
export const FIXED_DISK: InfoReply = { driveType: 'fixed', bus: 'sata', fstype: 'NTFS', label: 'Data', serial: '4ECE2639CE261A2B', size: 1_000_000_000_000, hasMedia: true };

/** The `dev` Node reports for a volume: the low 32 bits of its serial (0 when it has none). */
export function devOf(reply: InfoReply): number {
  return reply.serial === null ? 0 : Number.parseInt(reply.serial.slice(-8), 16) || 0;
}

const errno = (code: string): Error => Object.assign(new Error(`${code}: no volume`), { code });

export interface WorldRequest {
  cmd: string;
  letter: string;
  timeoutMs: number | undefined;
}

/** The drive letters of a pretend machine, and the stat and the helper over them. */
export class FakeVolumes {
  /** The volume in each letter; a letter with none is absent (ENOENT), a slot with `hasMedia: false` fails like an empty reader (UNKNOWN). */
  readonly slots = new Map<string, InfoReply>();
  /** Every root the stat was asked about, in order. */
  readonly statted: string[] = [];
  /** Every helper request, in order. */
  readonly requests: WorldRequest[] = [];
  /** The commands `has` answers true for. */
  readonly commands = new Set(['hello', 'volume.info', 'volume.eject']);
  /** Letters whose `volume.eject` is refused with this helper code. */
  readonly ejectRefusals = new Map<string, { code: string; message?: string; effect?: () => void }>();
  /** What a letter holds after an ok eject: nothing (a USB stick: the letter is gone) or an empty slot (a reader). */
  emptySlotAfterEject = true;
  /** Letters whose stat never settles until `release` (a dead network drive): the stats waiting. */
  readonly hung = new Map<string, Array<() => void>>();
  /** Runs before `volume.info` answers: a test swaps the card here to race the question. */
  beforeInfo: ((letter: string) => void) | undefined;
  /** Runs inside every stat, before it answers: a test moves its clock or takes the helper away here. */
  onStat: ((root: string) => void) | undefined;

  put(letter: string, reply: InfoReply): void {
    this.slots.set(letter, reply);
  }

  pull(letter: string): void {
    this.slots.delete(letter);
  }

  /** From now on the stat of this letter does not settle. */
  hang(letter: string): void {
    this.hung.set(letter, []);
  }

  /** The hung stats of this letter fail at last, and later ones answer again. */
  release(letter: string): void {
    for (const settle of this.hung.get(letter) ?? []) settle();
    this.hung.delete(letter);
  }

  readonly stat = (root: string): Promise<{ dev: number }> => {
    this.statted.push(root);
    this.onStat?.(root);
    const letter = root.slice(0, 1);
    const waiting = this.hung.get(letter);
    if (waiting !== undefined) return new Promise((_resolve, reject) => waiting.push(() => reject(errno('ETIMEDOUT'))));
    const reply = this.slots.get(letter);
    if (reply === undefined) return Promise.reject(errno('ENOENT'));
    if (!reply.hasMedia) return Promise.reject(errno('UNKNOWN'));
    return Promise.resolve({ dev: devOf(reply) });
  };

  readonly helper: VolumeHelper = {
    has: (cmd) => this.commands.has(cmd),
    request: <T>(cmd: string, args: object = {}, opts: RequestOptions = {}): Promise<T> => {
      const letter = String((args as { letter?: unknown }).letter);
      this.requests.push({ cmd, letter, timeoutMs: opts.timeoutMs });
      return this.answer(cmd, letter) as Promise<T>;
    },
  };

  private async answer(cmd: string, letter: string): Promise<unknown> {
    if (cmd === 'volume.info') this.beforeInfo?.(letter);
    const reply = this.slots.get(letter);
    if (reply === undefined) throw new HelperError('NOT_FOUND', `no volume has the letter ${letter}`);
    if (cmd === 'volume.info') return { ...reply };
    const refusal = this.ejectRefusals.get(letter);
    refusal?.effect?.();
    if (refusal !== undefined) throw new HelperError(refusal.code, refusal.message ?? 'the pretend helper refused');
    if (this.emptySlotAfterEject) this.slots.set(letter, { ...reply, bus: null, fstype: null, label: null, serial: null, size: null, hasMedia: false });
    else this.slots.delete(letter);
    return {};
  }

  /** The `volume.eject` requests, as letters. */
  ejects(): string[] {
    return this.requests.filter((r) => r.cmd === 'volume.eject').map((r) => r.letter);
  }

  /** The `volume.info` requests, as letters. */
  infos(): string[] {
    return this.requests.filter((r) => r.cmd === 'volume.info').map((r) => r.letter);
  }
}

/** A timer the test fires by hand: `schedule` is the `StatTimer`, `fire()` runs everything scheduled and not cancelled. */
export function manualTimer() {
  const pending = new Set<() => void>();
  /** The delay of every timer ever scheduled, in order. */
  const delays: number[] = [];
  return {
    delays,
    schedule: (fn: () => void, ms: number): (() => void) => {
      delays.push(ms);
      pending.add(fn);
      return () => {
        pending.delete(fn);
      };
    },
    fire(): void {
      for (const fn of pending) {
        pending.delete(fn);
        fn();
      }
    },
    get size(): number {
      return pending.size;
    },
  };
}
