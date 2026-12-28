import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { HealthView } from '@aim/core/events';
import { currentPlatform, isDesktop } from '@aim/core/platform';
import type { Platform } from '@aim/core/platform';
import { formatBytes } from '@aim/core/notifications';
import type { ExporterType, TestResult } from '@aim/core/plugins';
import type { AppSettings, ExporterInstance } from '@aim/core/settings';
import { invalidSettings, messageOf } from './errors.ts';
import type { FolderConfig } from './exporters/folder.ts';
import { freeBytes, mountedNow, onMountedFilesystem } from './fsutil.ts';
import type { RootStat } from './fsutil.ts';
import type { NotifyQueue } from './notifiers/queue.ts';
import type { PluginRegistry } from './plugins/registry.ts';
import { dedupeRoots, rootKey, sameRoot } from './root-compare.ts';
import { toolsReport } from './tool-needs.ts';
import type { ToolFetch, ToolLookup } from './tool-needs.ts';
import { leftOutNow, notUnpackedTools, resolveTool } from './tools.ts';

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
  /** The worker's operating system: how roots are compared and what a mountpoint is. This machine's when omitted. */
  platform?: Platform;
  /** The environment the worker was built with: the one its tool lookups read (`AIM_BUNDLED_TOOLS_DIR`, the mounts' system drive). Default `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** What the default probes ask of a Windows drive or share root (`fs.stat` by default; it is bounded by `ROOT_STAT_TIMEOUT_MS`). A test passes its own. */
  statRoot?: RootStat;
  /** What the walk to a missing root's nearest existing folder asks of each folder (`fs.stat` by default). A test passes its own, so no case reaches a real share. */
  statPath?: (p: string) => Promise<unknown>;
  /** A root's free space in bytes. Default: the filesystem's (`statfs`). */
  freeBytes?: (root: string) => Promise<number>;
  /** Whether a path sits on a mounted filesystem other than the root one. Default: `onMountedFilesystem`. */
  onMounted?: (p: string) => Promise<boolean>;
  /**
   * Whether a path's filesystem is there right now, for the "Destination not mounted" alert of a `require_mountpoint` root. Default: `mountedNow`:
   * the device test on Linux and macOS, and on Windows the drive or share root has to answer a stat.
   */
  isMountpoint?: (p: string) => Promise<boolean>;
  /** Run by the first check at least a day after the last run (or after `start()`); never rejects the check. It prunes the job log. */
  daily?: () => void | Promise<void>;
  /** The repairs the settings store made reading the stored document (`SettingsStore.repairs`), shown as `settings_repairs`. Default none. */
  repairs?: () => readonly string[];
  /** Where a tool is: file-system lookups only, nothing is started. Default: `resolveTool` (the tools folder, then PATH). A test passes its own. */
  resolveTool?: ToolLookup;
  /** The fetched tools the last `tools:fetch` could not unpack (Hugin's installer): their features read "Not available on Windows". Default: the record in the bundled folder (`notUnpackedTools`). */
  notUnpacked?: () => ReadonlySet<string>;
  /** The programs the Windows installer left out at the person's choice (the record `left-out-at-install.txt`): their rows read `left_out`, not missing. Default: what the tools lookup read (`leftOutNow`). */
  leftOut?: () => ReadonlySet<string>;
  /** What the worker knows about the fetch command (`tool-needs.ts` `ToolFetch`: its architecture, and whether it runs from a checkout that has the command). Default none: no row says to fetch. */
  toolFetch?: ToolFetch;
  /** Where a failed part of a check is said (the worker's log line). Default `console.warn`. */
  log?: (line: string) => void;
  /** Called after a check whose view differs from the one before it. */
  onChange?: (view: HealthView) => void;
}

/**
 * `p`, or the closest folder above it that exists (the filesystem root at the last). Each folder is asked of `statPath`, and the
 * path is cut by the rules of `platform`, so a Windows path is walked the same way on every system.
 */
async function nearestExisting(p: string, statPath: (p: string) => Promise<unknown>, platform: Platform): Promise<string> {
  const rules = platform === 'win32' ? path.win32 : path.posix;
  let dir = rules.resolve(p);
  for (;;) {
    try {
      await statPath(dir); // NOSONAR S9382: each step depends on the one before
      return dir;
    } catch {
      const parent = rules.dirname(dir);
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
  readonly tools: HealthView['tools'];
  /** Whether a tools report has been made yet: before it, an empty list means "not looked at", not "no tools". */
  readonly toolsChecked: boolean;
}

const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_LOW_DISK_BYTES = 5 * 1024 ** 3;
const TEST_TIMEOUT_MS = 15_000;
const ALERT_GAP_MS = 60 * 60_000;
const DAILY_GAP_MS = 24 * ALERT_GAP_MS;
const IMMICH = 'immich';
const FOLDER = 'folder';
/** How many distinct failure messages of one part of a check are remembered as said. */
const MAX_SAID = 8;
/** How many repair lines `/state` carries; the rest is counted. */
const MAX_REPAIRS = 10;
/** How much of a failed tools report's message `/state` carries. */
const TOOLS_ERROR_CHARS = 200;
/** A message as one plain line for the page: each run of control characters (a newline, an escape), format characters (a bidi override), line and paragraph separators and white space becomes one space. */
const oneLine = (text: string): string => text.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();

/** The first `MAX_REPAIRS` lines, then how many more there are. */
function shownRepairs(lines: readonly string[]): string[] {
  if (lines.length <= MAX_REPAIRS) return [...lines];
  return [...lines.slice(0, MAX_REPAIRS), `and ${lines.length - MAX_REPAIRS} more`];
}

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
 * `system.error`, at most once an hour per instance and root; so does a `require_mountpoint` root
 * that is not a mountpoint. The same timer runs `daily` once a day.
 */
export class HealthMonitor {
  private readonly deps: HealthMonitorDeps;
  private readonly intervalMs: number;
  private readonly lowDiskBytes: number;
  private readonly now: () => Date;
  private readonly platform: Platform;
  private readonly freeBytes: (root: string) => Promise<number>;
  private readonly statPath: (p: string) => Promise<unknown>;
  private readonly onMounted: (p: string) => Promise<boolean>;
  private readonly isMountpoint: (p: string) => Promise<boolean>;
  /** Instance id → the root of its last low-disk alert and when it went out (epoch ms). */
  private readonly alerted = new Map<string, { root: string; at: number }>();
  /** Instance id → root → when its last "Destination not mounted" alert went out (epoch ms). */
  private readonly unmountedAlerted = new Map<string, Map<string, number>>();
  /** When `daily` last ran, or the time of the first check after `start()` (epoch ms). */
  private dailyAt: number | undefined;
  private last: Checked = { immich: {}, roots: {}, tools: [], toolsChecked: false };
  private shown: string;
  /** What each part of a check failed with and said so (part → its last `MAX_SAID` distinct messages): a message in the list is not said again; a success of the part clears it. */
  private readonly said = new Map<string, string[]>();
  /** Whether a tools report has been made (one that failed does not count). */
  private toolsMade = false;
  /** Why the last tools report failed (the message, cut short), kept while none has been made: `view()` sends it so the page can say the check failed. */
  private toolsError: string | undefined;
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
    this.statPath = deps.statPath ?? stat;
    this.platform = deps.platform ?? currentPlatform();
    this.onMounted = deps.onMounted ?? ((p) => onMountedFilesystem(p, undefined, this.platform, deps.statRoot));
    this.isMountpoint = deps.isMountpoint ?? ((p) => mountedNow(p, this.platform, deps.env ?? process.env, deps.statRoot));
    this.shown = comparable(this.view());
  }

  /** One check now, then one every interval; the timer never keeps the process alive. */
  start(): void {
    this.stop();
    this.stopped = false;
    this.dailyAt = undefined;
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
      tools: this.last.tools,
      tools_checked: this.last.toolsChecked,
      ...(!this.last.toolsChecked && this.toolsError !== undefined ? { tools_error: this.toolsError } : {}),
      notifiers: notify.lastResults(),
      settings_repairs: shownRepairs(this.deps.repairs?.() ?? []),
    };
  }

  /** Runs `daily` when a day has passed since it last ran; the first check only starts the day (the start-up sweep did the work). */
  private runDaily(): void {
    const { daily } = this.deps;
    if (daily === undefined || this.stopped) return;
    const at = this.now().getTime();
    this.dailyAt ??= at;
    if (at - this.dailyAt < DAILY_GAP_MS) return;
    this.dailyAt = at;
    try {
      Promise.resolve(daily()).catch(() => undefined);
    } catch {
      // The next run is a day away; the checks go on.
    }
  }

  private async runCheck(): Promise<void> {
    this.runDaily();
    try {
      const enabled = this.enabledExporters();
      if (enabled === undefined) {
        this.announce();
        return;
      }
      const ofType = (type: string): ExporterInstance[] => enabled.filter((e) => e.type === type);
      // The tools report is file-system lookups only, so it is taken at once and is in `view()` as soon as it is ready, not after an
      // Immich test that may take 15 s; the state frame still goes out once, when the check ends.
      const tools = this.checkTools().then((report) => {
        this.last = { ...this.last, tools: report, toolsChecked: this.toolsMade };
        return report;
      });
      const [immich, roots] = await Promise.all([
        Promise.all(ofType(IMMICH).map(async (e) => [e.id, await this.checkImmich(e)] as const)),
        Promise.all(ofType(FOLDER).map(async (e) => [e.id, await this.checkRoot(e)] as const)),
      ]);
      this.last = { immich: byId(immich), roots: byId(roots), tools: await tools, toolsChecked: this.toolsMade };
      this.forgetAlerts();
      this.said.delete('check');
    } catch (e) {
      // A check that fails keeps the last result.
      this.fail('check', 'health check failed', e);
    }
    this.announce();
  }

  /** The enabled exporter instances of the stored settings; none (and the reason said once) when they cannot be read, so the last result stands. */
  private enabledExporters(): ExporterInstance[] | undefined {
    try {
      const enabled = this.deps.settings().exporters.filter((e) => e.enabled);
      this.said.delete('settings');
      return enabled;
    } catch (e) {
      this.fail('settings', 'health check: the settings could not be read', e);
      return undefined;
    }
  }

  /** Says `what` and the error's message in the log, unless `part` said that message among its last `MAX_SAID` (failures that take turns, or carry a time, do not fill the log one line per interval). */
  private fail(part: string, what: string, error: unknown): void {
    const message = messageOf(error);
    const before = this.said.get(part) ?? [];
    if (before.includes(message)) return;
    this.said.set(part, [...before, message].slice(-MAX_SAID));
    try {
      (this.deps.log ?? console.warn)(`${what}: ${message}`);
    } catch {
      // A broken log must not stop the checks.
    }
  }

  /** Drops the alert times of instances this check had no root for: deleted, disabled or broken. */
  private forgetAlerts(): void {
    for (const id of this.alerted.keys()) {
      if (!(id in this.last.roots)) this.alerted.delete(id);
    }
    for (const id of this.unmountedAlerted.keys()) {
      if (!(id in this.last.roots)) this.unmountedAlerted.delete(id);
    }
  }

  /** The tools report for the stored settings (the lookups are file-system reads); the last one stands when it cannot be made, and the reason is logged once. */
  private async checkTools(): Promise<HealthView['tools']> {
    try {
      const report = await toolsReport(this.deps.settings(), this.deps.resolveTool ?? resolveTool, this.platform, (this.deps.notUnpacked ?? (() => notUnpackedTools(this.deps.env ?? process.env, this.platform)))(), this.deps.toolFetch, (this.deps.leftOut ?? leftOutNow)(), isDesktop(this.deps.env ?? process.env));
      this.said.delete('tools');
      this.toolsMade = true;
      this.toolsError = undefined;
      return report;
    } catch (e) {
      this.fail('tools', 'health check: the tools report failed', e);
      this.toolsError = oneLine(messageOf(e)).slice(0, TOOLS_ERROR_CHARS);
      return this.last.tools;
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
    return await bounded(exporter.test.bind(exporter), TEST_TIMEOUT_MS);
  }

  /**
   * Free space of the instance's root, and whether it sits on a mounted filesystem other than the
   * root one (not the folder exporter's literal `require_mountpoint`); a root that
   * cannot be read is empty and unmounted and raises no alert. One that is not there yet is also
   * `exists: false`, but only when its nearest existing ancestor is on a mounted filesystem: below
   * an unmounted share's missing mountpoint it still reads "not mounted". A folder
   * instance whose config does not parse is left out.
   */
  private async checkRoot(instance: ExporterInstance): Promise<RootHealth | undefined> {
    const config = this.configOf(instance);
    if (config === undefined) return undefined;
    const root = config.root;
    await this.warnUnmounted(instance.id, config);
    let health: RootHealth;
    try {
      const [free, mounted] = await Promise.all([this.freeBytes(root), this.onMounted(root)]);
      health = { path: root, free_bytes: free, mounted };
    } catch (e) {
      // A root that is not there yet is not an alarm: the Folder exporter creates it on the first copy.
      const gone = (e as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
      const notCreated = gone && (await this.onMounted(await nearestExisting(root, this.statPath, this.platform)));
      return { path: root, free_bytes: 0, mounted: false, ...(notCreated ? { exists: false as const } : {}) };
    }
    this.warnLowDisk(instance.id, root, health.free_bytes);
    return health;
  }

  private configOf(instance: ExporterInstance): FolderConfig | undefined {
    try {
      return parseConfig(this.deps.registry, instance).config as FolderConfig;
    } catch {
      return undefined;
    }
  }

  /**
   * A `system.error` "Destination not mounted" for each root of a `require_mountpoint` instance that is not itself a
   * mountpoint (the Folder exporter's own test: a root that cannot be read is not one), at most once an hour per root;
   * none once `stop()` was called. Never throws.
   */
  private async warnUnmounted(id: string, config: FolderConfig): Promise<void> {
    if (!config.require_mountpoint) return;
    // `D:\Photos` and `d:/photos/` are one root on Windows: probed and alerted once.
    const roots = dedupeRoots([config.root, config.videos_root, config.audio_root].filter((r): r is string => r !== undefined && r !== ''), this.platform);
    await Promise.all(roots.map(async (root) => {
      const mounted = await this.isMountpoint(root).catch(() => false);
      if (!mounted) this.alertUnmounted(id, root);
    }));
  }

  private alertUnmounted(id: string, root: string): void {
    if (this.stopped) return;
    const at = this.now();
    const roots = this.unmountedAlerted.get(id) ?? new Map<string, number>();
    this.unmountedAlerted.set(id, roots);
    const key = rootKey(root, this.platform);
    const previous = roots.get(key);
    if (previous !== undefined && at.getTime() - previous < ALERT_GAP_MS) return;
    roots.set(key, at.getTime());
    try {
      this.deps.notify.dispatch({
        name: 'system.error',
        at: at.toISOString(),
        message: `Destination not mounted: ${root} is not a mountpoint`,
      });
    } catch {
      // The alert is lost; the next one is due in an hour.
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
    if (previous !== undefined && sameRoot(previous.root, root, this.platform) && at.getTime() - previous.at < ALERT_GAP_MS) return;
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
