import { and, eq, sql } from 'drizzle-orm';
import { settings } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import type { Platform } from '@aim/core/platform';
import { isDesktop } from '@aim/core/platform';
import { defaultGeneral, defaultSourceInstances, normaliseSettings, parseSettings, settingsFromEnvReport } from '@aim/core/settings';
import type { AppSettings, ExporterInstance, InstanceListName, SettingsRepair } from '@aim/core/settings';

const KEY = 'app';
const LABELS: Record<InstanceListName, string> = { exporters: 'Destination', transforms: 'Transform', notifiers: 'Notifier', sources: 'Source' };
const MAX_NAME = 60;

/** An instance's stored name cut to `MAX_NAME` characters, "..." after a cut one; undefined when it has none. */
function shortName(name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  return name.slice(0, MAX_NAME) + (name.length > MAX_NAME ? '...' : '');
}

/**
 * One repair of the lenient read in short words for the owner (SW-A-01), worded here from the structured repair, not from core's log
 * line: an invalid instance is not in use at all ("Destination 'NAS' (folder) was not in use: ..."), any other invalid field falls
 * back to its default. The stored name and type of an instance are text and no secret; the message is the schema's own.
 */
export function describeRepair(repair: SettingsRepair): string {
  if (repair.kind === 'unreadable') return repair.message;
  if (repair.kind === 'default_used') return `${repair.path}: ${repair.message}; the default is used`;
  const type = repair.type === undefined ? '' : ` (${repair.type.slice(0, MAX_NAME)})`;
  return `${LABELS[repair.list]} ${whoOf(repair)}${type} was not in use: ${repair.message}`;
}

/** A dropped instance by its stored name (`'NAS'`), or by its place in the stored list (`number 2`) when it has no name. */
function whoOf(repair: Extract<SettingsRepair, { kind: 'instance_dropped' }>): string {
  const name = shortName(repair.name);
  return name === undefined ? `number ${repair.index + 1}` : `'${name}'`;
}

/** What `droppedDestinations` says when the repair took away the exporters as a whole, not one instance. */
const EVERY_DESTINATION = 'every destination';

/**
 * The destination a repair took away, worded for the job log, or undefined when it took none (D58). Only the exporters matter: a
 * dropped exporter instance is a copy the owner configured and the job no longer makes; a whole document that could not be read, or an
 * `exporters` field that is not a list, took them all. A dropped transform, notifier or source, or a general field that fell back to
 * its default, loses no copy of a file.
 */
function destinationLost(repair: SettingsRepair): string | undefined {
  if (repair.kind === 'unreadable') return EVERY_DESTINATION;
  if (repair.kind === 'default_used') return repair.path === 'exporters' ? EVERY_DESTINATION : undefined;
  return repair.list === 'exporters' ? whoOf(repair) : undefined;
}

/**
 * Settings are one JSON document in the `settings` table; the web app is its
 * only writer, apart from the worker's seed and its one write-back (a retired
 * default extensions list, R661). The worker reads it at start-up and on
 * `reload()`. On the very first run (no row) it seeds the row from AIM_* env
 * vars; after that the stored values win.
 */
export class SettingsStore {
  private current: AppSettings | undefined;
  private repaired: string[] = [];
  private dropped: string[] = [];
  private readonly listeners = new Set<(s: AppSettings) => void>();
  private readonly db: Db;
  private readonly env: NodeJS.ProcessEnv;
  private readonly log: (line: string) => void;
  private readonly platform: Platform;

  /** `platform`: what a NEW install's defaults depend on (the seed only, Task 192); the worker passes its own, default `linux`. */
  constructor(db: Db, env: NodeJS.ProcessEnv, opts: { log?: (line: string) => void; platform?: Platform } = {}) {
    this.db = db;
    this.env = env;
    this.log = opts.log ?? console.warn;
    this.platform = opts.platform ?? 'linux';
  }

  load(): AppSettings {
    this.current ??= this.read();
    return this.current;
  }

  get(): AppSettings {
    return this.load();
  }

  /** Re-read the row, cache it and notify listeners. */
  reload(): AppSettings {
    this.current = this.read();
    for (const fn of this.listeners) {
      try {
        fn(this.current);
      } catch (err) {
        this.log(
          `settings: change listener failed (${err instanceof Error ? err.message : String(err)})`,
        );
      }
    }
    return this.current;
  }

  /** Test hook: forgets the stored document, seeds a new one from env as on a first run, and notifies listeners. */
  reset(): AppSettings {
    this.db.delete(settings).where(eq(settings.key, KEY)).run();
    return this.reload();
  }

  onChange(fn: (s: AppSettings) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /**
   * What the lenient read of the stored document repaired, in short words (SW-A-01): an instance it dropped is not in use, so a job
   * can run without a destination the owner configured. The repairs are not written back, so they stay until the owner saves the
   * document again; a reload recomputes them. The earlier-default extensions list is not among them (it loses nothing, R661).
   */
  repairs(): string[] {
    this.load();
    return [...this.repaired];
  }

  /**
   * The destinations the lenient read took away (D58), each by its stored name or place (`'NAS'`, `number 2`), `every destination` when the
   * document could not be read or its exporters were not a list; empty when nothing was lost. While any is listed, the after-import step
   * of a drop folder moves and deletes nothing: the files stay until the owner saves Settings again, and the reload that follows clears it.
   * Harmless repairs (a dropped notifier, transform or source, a field back at its default) are not listed.
   */
  droppedDestinations(): string[] {
    this.load();
    return [...this.dropped];
  }

  enabledExporters(): ExporterInstance[] {
    return this.get()
      .exporters.filter((e) => e.enabled)
      .sort((a, b) => a.order - b.order);
  }

  private read(): AppSettings {
    const row = this.db.select().from(settings).where(eq(settings.key, KEY)).get();
    return row ? this.parseStored(row.value) : this.seed();
  }

  /**
   * First run: defaults plus env, inserted as the settings row unless one appeared since the
   * read (the web saved in between); the row is then read back so that save wins. The platform decides two defaults, here and
   * nowhere else (design 6.6): the sources a new install starts with and "Unmount when done" (off on Windows, D71); an env value
   * wins over the platform's general default. A stored document is never changed by the platform.
   */
  private seed(): AppSettings {
    const report = settingsFromEnvReport(this.env);
    for (const r of report.rejected) {
      this.log(`settings: ignoring ${r.env}=${JSON.stringify(r.value)} (${r.message})`);
    }
    for (const a of report.accepted) this.log(`settings: ${a.env}=${JSON.stringify(a.value)} ${a.message}`);
    const desktop = isDesktop(this.env);
    const doc = parseSettings({ general: { ...defaultGeneral(this.platform, desktop), ...report.values }, sources: defaultSourceInstances(this.platform, desktop) });
    this.db
      .insert(settings)
      .values({ key: KEY, value: JSON.stringify(doc) })
      .onConflictDoNothing()
      .run();
    const row = this.db.select().from(settings).where(eq(settings.key, KEY)).get();
    return row ? this.parseStored(row.value) : doc;
  }

  /**
   * Parse the stored text, repairing it field by field and logging each repair. The repairs are not written back, with one
   * exception (R661): a stored extensions list that was a retired default is replaced by the current one in the row, once, so the
   * line that says so is logged once and not at every start and every Settings save.
   */
  private parseStored(text: string): AppSettings {
    const { settings: parsed, replaced, repairs, migrated } = normaliseSettings(text);
    for (const line of replaced) this.log('settings: ' + line);
    // The extensions migration is in `replaced` but not in `repairs`: it loses nothing and is written back below. One instance can fail
    // the schema in several ways with the same words; the owner reads each line once.
    this.repaired = [...new Set(repairs.map((repair) => describeRepair(repair)))];
    this.dropped = [...new Set(repairs.flatMap((r) => destinationLost(r) ?? []))];
    if (migrated !== undefined) this.writeBack(text, migrated);
    return parsed;
  }

  /**
   * Replaces the row `was` by `migrated`, the stored document in its normalised shape with the extensions list migrated, and bumps the
   * row's `revision` like any save, so a Settings page open on the old document is refused its save. Only while the row still holds
   * `was` (the web may have saved since it was read: its save wins), and a failure here never fails the start: the migrated list is
   * in use either way and the next read tries again.
   */
  private writeBack(was: string, migrated: string): void {
    try {
      this.db.update(settings).set({ value: migrated, revision: sql`${settings.revision} + 1` }).where(and(eq(settings.key, KEY), eq(settings.value, was))).run();
    } catch (err) {
      this.log(`settings: could not write the current default extensions back (${err instanceof Error ? err.message : String(err)})`);
    }
  }
}
