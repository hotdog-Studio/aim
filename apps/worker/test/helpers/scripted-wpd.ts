// An in-process stand-in for the device helper's portable-device commands (Task 205): the part of `WinHelper` the WPD transport uses
// (`has`, `request`), answering from what a test sets and holding a `wpd.copy` open until the test settles it, so a test decides
// when each event and each reply arrives. Nothing here starts a process or touches a device; every test using it runs on every platform.
import { HelperError } from '../../src/win-helper.ts';
import type { RequestOptions } from '../../src/win-helper.ts';
import type { WpdHelper } from '../../src/sources/camera/wpd-transport.ts';

/** One `wpd.copy` request that is still open: what it asked, the way to send its events and the way to answer it. */
export interface OpenCopy {
  args: { device: string; handles: string[]; dir: string; tag: string };
  /** Sends a `{ event: 'file', ... }` line before the reply. */
  event(body: Record<string, unknown>): void;
  /** The final reply, `{ copied, failed }`. */
  done(copied: number, failed?: number): void;
  /** The final reply as an error code (`DEVICE_GONE`, `BUSY`, `CANCELLED`, `HELPER_DIED`). */
  fail(code: string, message?: string): void;
  settled: boolean;
}

export interface Sent {
  cmd: string;
  args: Record<string, unknown>;
}

const ALL = ['hello', 'wpd.cancel', 'wpd.copy', 'wpd.files', 'wpd.list'];

export class ScriptedWpd implements WpdHelper {
  /** False: the helper is down or restarting, `has` answers false and a request is refused. */
  up = true;
  readonly commands = new Set(ALL);
  /** Every request, in order. */
  readonly sent: Sent[] = [];
  /** What `wpd.list` answers. */
  list: () => Promise<unknown> = () => Promise.resolve({ devices: [], unreadable: [] });
  /** What `wpd.files` answers. */
  files: (args: Record<string, unknown>) => Promise<unknown> = () => Promise.resolve({ files: [], storages: 0 });
  /** Every `wpd.copy` request, open or settled. */
  readonly copies: OpenCopy[] = [];
  /** True: a `wpd.cancel` that names an open copy by its tag answers that copy `CANCELLED` at once, as the real helper does. */
  cancelsAnswerAtOnce = true;
  /** What `restart` does when a test sets it: a request to restart the (device) helper; absent, the helper cannot be restarted on request. */
  restart: ((why?: { reason: string; report: boolean }) => Promise<boolean>) | undefined;
  /** What `ejectMayBeRunning` answers when a test sets it: whether the card reader may still be inside an eject on this helper. Absent: no eject can be running. */
  ejectMayBeRunning: (() => boolean) | undefined;
  private waiters: Array<{ count: number; resolve: () => void }> = [];

  has(cmd: string): boolean {
    return this.up && this.commands.has(cmd);
  }

  request<T>(cmd: string, args: object = {}, opts: RequestOptions = {}): Promise<T> {
    const given = args as Record<string, unknown>;
    this.sent.push({ cmd, args: given });
    if (!this.up) return Promise.reject(new HelperError('HELPER_UNAVAILABLE', 'the device helper is not running'));
    switch (cmd) {
      case 'wpd.list':
        return this.list() as Promise<T>;
      case 'wpd.files':
        return this.files(given) as Promise<T>;
      case 'wpd.cancel':
        return Promise.resolve(this.cancel(given) as T);
      case 'wpd.copy':
        return this.open(given as OpenCopy['args'], opts);
      default:
        return Promise.reject(new HelperError('UNKNOWN_COMMAND', `unknown command: ${cmd}`));
    }
  }

  private cancel(args: Record<string, unknown>): { cancelled: boolean } {
    const target = this.copies.find((c) => !c.settled && c.args.tag === args.tag);
    if (target !== undefined && this.cancelsAnswerAtOnce) target.fail('CANCELLED', 'cancelled');
    return { cancelled: target !== undefined };
  }

  private open<T>(args: OpenCopy['args'], opts: RequestOptions): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const copy: OpenCopy = {
        args,
        settled: false,
        event: (body) => {
          if (!copy.settled) opts.onEvent?.({ id: 0, event: 'file', ...body });
        },
        done: (copied, failed = 0) => {
          copy.settled = true;
          resolve({ copied, failed } as T);
        },
        fail: (code, message = code) => {
          copy.settled = true;
          reject(new HelperError(code, message));
        },
      };
      this.copies.push(copy);
      for (const w of this.waiters.filter((x) => this.copies.length >= x.count)) w.resolve();
      this.waiters = this.waiters.filter((x) => this.copies.length < x.count);
    });
  }

  /** Resolves once the `count`-th `wpd.copy` request has been sent (now, or later). */
  whenCopies(count: number): Promise<void> {
    if (this.copies.length >= count) return Promise.resolve();
    return new Promise<void>((resolve) => this.waiters.push({ count, resolve }));
  }

  /** The commands sent, in order. */
  commandsSent(): string[] {
    return this.sent.map((s) => s.cmd);
  }
}

/** A `wpd.list` reply with these devices. */
export const listOf = (devices: unknown[], unreadable: unknown[] = []): { devices: unknown[]; unreadable: unknown[] } => ({ devices, unreadable });

/** A camera as the helper's `wpd.list` reports it. */
export const deviceOf = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  vendor: 'Canon Inc.',
  model: 'Canon EOS R5',
  serial: '000A1B2C3D4E',
  name: 'Canon EOS R5',
  protocol: 'PTP: 1.00',
  ...extra,
});
