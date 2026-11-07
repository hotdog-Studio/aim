import type { DeviceInfo, Source, SourceSession } from '@aim/core/plugins';
import type { LogLevel } from './bus.ts';
import type { Device } from './devices.ts';
import { messageOf } from './errors.ts';

/** Why a job fails when its card is pulled (R6), and why an open that ended after the pull fails. */
export const DEVICE_REMOVED = 'Device removed';

/**
 * The key a device is held under: its device path, else its port, else its volume id under its
 * instance, so two instances that report one id are two devices (the second is held, R-sources).
 */
export function keyOf(info: DeviceInfo): string {
  return info.devPath ?? info.port ?? `${info.sourceInstance}\u0000${info.id}`;
}

/** What the opener needs of the device manager. */
export interface SessionHost {
  /** The connected cards by key; read, never changed. */
  devices: ReadonlyMap<string, Device>;
  log(level: LogLevel, line: string): void;
}

/** Opens the cards' sessions, one `source.open` per device at a time. */
export class SessionOpener {
  private readonly host: SessionHost;
  private readonly opening = new WeakMap<Device, Promise<SourceSession>>();

  constructor(host: SessionHost) {
    this.host = host;
  }

  /** Whether `device` is still the card connected at its key: not pulled, nor replaced by a re-plug. */
  isConnected(device: Device): boolean {
    return this.host.devices.get(keyOf(device.info)) === device;
  }

  /**
   * One `source.open` per device at a time: a manual import during the auto mount joins the
   * pending open instead of mounting the card a second time.
   */
  openOnce(device: Device, source: Source): Promise<SourceSession> {
    const pending = this.opening.get(device);
    if (pending) return pending;
    const opened = source
      .open(device.info)
      .then((session) => this.keep(device, session))
      .finally(() => {
        this.opening.delete(device);
      });
    this.opening.set(device, opened);
    return opened;
  }

  /**
   * Stores the session an open gave the card. A card pulled while it was being opened never gets
   * it: the mount the open made is undone (a failure only logged), and the open fails as removed.
   */
  private async keep(device: Device, session: SourceSession): Promise<SourceSession> {
    if (this.isConnected(device)) {
      device.session = session;
      return session;
    }
    try {
      await session.close();
    } catch (e) {
      this.host.log(
        'warn',
        `unmount of ${device.info.id} after it was pulled failed: ${messageOf(e)}`,
      );
    }
    throw new Error(DEVICE_REMOVED);
  }
}
