import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { HealthView } from '@aim/core/events';
import { formatBytes } from '@aim/core/notifications';
import type { ExporterType, TestResult } from '@aim/core/plugins';
import type { AppSettings, ExporterInstance } from '@aim/core/settings';
import { invalidSettings, messageOf } from './errors.ts';
import type { FolderConfig } from './exporters/folder.ts';
import { freeBytes, onMountedFilesystem } from './fsutil.ts';
import type { NotifyQueue } from './notifiers/queue.ts';
import type { PluginRegistry } from './plugins/registry.ts';

export interface HealthMonitorDeps {
  registry: PluginRegistry;
  settings: () => AppSettings;
  notify: Pick<NotifyQueue, 'dispatch' | 'lastResults'>;
  version: string;
  schema: number;
  /** Gap between checks. Default 60000. */
  intervalMs?: number;
  /** A folder root with less free space raises a `system.error`. Default 5 GiB. */
  lowDiskBytes?: number;
  now?: () => Date;
  /** A root's free space in bytes. Default: the filesystem's (`statfs`). */
  freeBytes?: (root: string) => Promise<number>;
  /** Whether a path sits on a mounted filesystem other than the root one. Default: `onMountedFilesystem` (R114). */
  onMounted?: (p: string) => Promise<boolean>;
  /** Called after a check whose view differs from the one before it. */
  onChange?: (view: HealthView) => void;
}

/** `p`, or the closest folder above it that exists (the filesystem root at the last). */
async function nearestExisting(p: string): Promise<string> {
  let dir = path.resolve(p);
  for (;;) {
    try {
      await stat(dir); // NOSONAR S9382: each step depends on the one before
      return dir;
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return dir;
      dir = parent;
    }
  }
}

type ImmichHealth = HealthView['immich'][string];
type RootHealth = HealthView['roots'][string];

interface Checked {
  readonly immich: HealthView['immich'];
  readonly roots: HealthView['roots'];
}

const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_LOW_DISK_BYTES = 5 * 1024 ** 3;
const TEST_TIMEOUT_MS = 15_000;
const ALERT_GAP_MS = 60 * 60_000;
const IMMICH = 'immich';
const FOLDER = 'folder';

/** The instance's type and its config parsed by that type's schema; throws the reason when either fails. */
function parseConfig(registry: PluginRegistry, instance: ExporterInstance): { type: ExporterType; config: unknown } {
  const type = registry.exporters.get(instance.type);
  if (type === undefined) throw new Error(`Unknown exporter type "${instance.type}"`);
  const parsed = type.config.safeParse(instance.config);
  if (parsed.success) return { type, config: parsed.data };
  throw new Error(invalidSettings(parsed.error.issues));
}

/** `test` raced against `ms`; the timer never outlives the race. */
async function bounded(test: () => Promise<TestResult>, ms: number): Promise<TestResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${ms / 1000} s`)), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([test(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The view as `announce()` compares it: without the Immich `checked_at`, which moves on every
 * check, and with each root's free space as the status strip shows it (`formatBytes`), which
 * moves whenever anything writes to that disk; so neither pushes a state frame each interval.
 */
function comparable(view: HealthView): string {
  const immich = Object.fromEntries(Object.entries(view.immich).map(([id, { ok, message }]) => [id, { ok, message }]));
  const roots = Object.fromEntries(
    Object.entries(view.roots).map(([id, root]) => [id, { ...root, free_bytes: formatBytes(root.free_bytes) }]),
  );
  return JSON.stringify({ ...view, immich, roots });
}

/** The entries that have a value, as a map by instance id. */
function byId<T>(entries: ReadonlyArray<readonly [string, T | undefined]>): Record<string, T> {
  return Object.fromEntries(entries.filter((e): e is readonly [string, T] => e[1] !== undefined));
}

/**
 * Checks every enabled Immich instance's connection and every enabled folder instance's root,
 * once at `start()` and then every interval, for `/state.health`. A root short of space raises a
 * `system.error`, at most once an hour per instance and root.
 */
export class HealthMonitor {
  private readonly deps: HealthMonitorDeps;
  private readonly intervalMs: number;
  private readonly lowDiskBytes: number;
  private readonly now: () => Date;
  private readonly freeBytes: (root: string) => Promise<number>;
  private readonly onMounted: (p: string) => Promise<boolean>;
  /** Instance id → the root of its last low-disk alert and when it went out (epoch ms). */
  private readonly alerted = new Map<string, { root: string; at: number }>();
  private last: Checked = { immich: {}, roots: {} };
  private shown: string;
  private inFlight: Promise<void> | undefined;
  /** The one extra check queued behind `inFlight` (see `check()`). */
  private rerun: Promise<void> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(deps: HealthMonitorDeps) {
    this.deps = deps;
    this.intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.lowDiskBytes = deps.lowDiskBytes ?? DEFAULT_LOW_DISK_BYTES;
    this.now = deps.now ?? (() => new Date());
    this.freeBytes = deps.freeBytes ?? freeBytes;
    this.onMounted = deps.onMounted ?? onMountedFilesystem;
    this.shown = comparable(this.view());
  }

  /** One check now, then one every interval; the timer never keeps the process alive. */
  start(): void {
    this.stop();
    this.stopped = false;
    this.timer = setInterval(() => {
      this.check().catch(() => undefined);
    }, this.intervalMs);
    this.timer.unref?.();
    this.check().catch(() => undefined);
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Never rejects. A call while a check runs gets one more check after it, shared by every such
   * call: it may come from a settings change that the running check read too early. That extra
   * check is skipped once `stop()` was called.
   */
  check(): Promise<void> {
    if (this.inFlight === undefined) {
      this.inFlight = this.runCheck().finally(() => {
        this.inFlight = undefined;
      });
      return this.inFlight;
    }
    this.rerun ??= this.inFlight.then(() => {
      this.rerun = undefined;
      return this.stopped ? undefined : this.check();
    });
    return this.rerun;
  }

  /** The last check's result (empty before the first) and the notifiers' last outcomes. */
  view(): HealthView {
    const { version, schema, notify } = this.deps;
    return {
      worker_version: version,
      schema,
      immich: this.last.immich,
      roots: this.last.roots,
      notifiers: notify.lastResults(),
    };
  }

  private async runCheck(): Promise<void> {
    try {
      const enabled = this.deps.settings().exporters.filter((e) => e.enabled);
      const ofType = (type: string): ExporterInstance[] => enabled.filter((e) => e.type === type);
      const [immich, roots] = await Promise.all([
        Promise.all(ofType(IMMICH).map(async (e) => [e.id, await this.checkImmich(e)] as const)),
        Promise.all(ofType(FOLDER).map(async (e) => [e.id, await this.checkRoot(e)] as const)),
      ]);
      this.last = { immich: byId(immich), roots: byId(roots) };
      this.forgetAlerts();
    } catch {
      // Unreadable settings keep the last result.
    }
    this.announce();
  }

  /** Drops the alert times of instances this check had no root for: deleted, disabled or broken. */
  private forgetAlerts(): void {
    for (const id of this.alerted.keys()) {
      if (!(id in this.last.roots)) this.alerted.delete(id);
    }
  }

  private async checkImmich(instance: ExporterInstance): Promise<ImmichHealth> {
    let result: TestResult;
    try {
      result = await this.testImmich(instance);
    } catch (e) {
      result = { ok: false, message: messageOf(e) };
    }
    return { ok: result.ok, message: result.message, checked_at: this.now().toISOString() };
  }

  private async testImmich(instance: ExporterInstance): Promise<TestResult> {
    const { type, config } = parseConfig(this.deps.registry, instance);
    const exporter = type.create(instance.id, config);
    if (exporter.test === undefined) throw new Error('This exporter has no connection test');
    return bounded(exporter.test.bind(exporter), TEST_TIMEOUT_MS);
  }

  /**
   * Free space of the instance's root, and whether it sits on a mounted filesystem other than the
   * root one (R114, R117: not the folder exporter's literal `require_mountpoint`); a root that
   * cannot be read is empty and unmounted and raises no alert. One that is not there yet is also
   * `exists: false`, but only when its nearest existing ancestor is on a mounted filesystem: below
   * an unmounted share's missing mountpoint it still reads "not mounted" (SW-A-16). A folder
   * instance whose config does not parse is left out.
   */
  private async checkRoot(instance: ExporterInstance): Promise<RootHealth | undefined> {
    const root = this.rootOf(instance);
    if (root === undefined) return undefined;
    let health: RootHealth;
    try {
      const [free, mounted] = await Promise.all([this.freeBytes(root), this.onMounted(root)]);
      health = { path: root, free_bytes: free, mounted };
    } catch (e) {
      // A root that is not there yet is not an alarm: the Folder exporter creates it on the first copy (SW-A-16).
      const gone = (e as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
      const notCreated = gone && (await this.onMounted(await nearestExisting(root)));
      return { path: root, free_bytes: 0, mounted: false, ...(notCreated ? { exists: false as const } : {}) };
    }
    this.warnLowDisk(instance.id, root, health.free_bytes);
    return health;
  }

  private rootOf(instance: ExporterInstance): string | undefined {
    try {
      return (parseConfig(this.deps.registry, instance).config as Pick<FolderConfig, 'root'>).root;
    } catch {
      return undefined;
    }
  }

  /**
   * A `system.error` when `root` is short of space, unless this instance had one for the same root
   * within the hour; none once `stop()` was called. Never throws, so the root's health stands.
   */
  private warnLowDisk(id: string, root: string, free: number): void {
    if (this.stopped || free >= this.lowDiskBytes) return;
    const at = this.now();
    const previous = this.alerted.get(id);
    if (previous?.root === root && at.getTime() - previous.at < ALERT_GAP_MS) return;
    this.alerted.set(id, { root, at: at.getTime() });
    try {
      this.deps.notify.dispatch({
        name: 'system.error',
        at: at.toISOString(),
        message: `Only ${formatBytes(free)} free on ${root}`,
      });
    } catch {
      // The alert is lost; the next one is due in an hour.
    }
  }

  /** Tells `onChange` when the view differs from the last one it saw, as `comparable` sees them; never throws. */
  private announce(): void {
    if (this.stopped) return;
    try {
      const view = this.view();
      const text = comparable(view);
      if (text === this.shown) return;
      this.shown = text;
      this.deps.onChange?.(view);
    } catch {
      // A broken listener must not stop the next check.
    }
  }
}
