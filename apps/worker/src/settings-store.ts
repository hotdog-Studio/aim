import { eq } from 'drizzle-orm';
import { settings } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import {
  AppSettingsSchema,
  GeneralSettingsSchema,
  defaultSettings,
  parseSettings,
  settingsFromEnvReport,
} from '@aim/core/settings';
import type { AppSettings, ExporterInstance } from '@aim/core/settings';

const KEY = 'app';
const MAX_REPAIR_ROUNDS = 10;
const INSTANCE_LISTS = new Set(['exporters', 'transforms', 'notifiers']);
const GENERAL_KEYS = new Set(Object.keys(GeneralSettingsSchema.shape));

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Settings are one JSON document in the `settings` table; the web app is its
 * only writer. The worker reads it at start-up and on `reload()`. On the very
 * first run (no row) it seeds the row from AIM_* env vars; after that the
 * stored values win.
 */
export class SettingsStore {
  private current: AppSettings | undefined;
  private readonly listeners = new Set<(s: AppSettings) => void>();
  private readonly db: Db;
  private readonly env: NodeJS.ProcessEnv;
  private readonly log: (line: string) => void;

  constructor(db: Db, env: NodeJS.ProcessEnv, opts: { log?: (line: string) => void } = {}) {
    this.db = db;
    this.env = env;
    this.log = opts.log ?? console.warn;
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

  enabledExporters(): ExporterInstance[] {
    return this.get()
      .exporters.filter((e) => e.enabled)
      .sort((a, b) => a.order - b.order);
  }

  private read(): AppSettings {
    const row = this.db.select().from(settings).where(eq(settings.key, KEY)).get();
    return row ? this.parseStored(row.value) : this.seed();
  }

  /** First run: defaults plus env, inserted as the settings row. */
  private seed(): AppSettings {
    const report = settingsFromEnvReport(this.env);
    for (const r of report.rejected) {
      this.log(`settings: ignoring ${r.env}=${JSON.stringify(r.value)} (${r.message})`);
    }
    const doc = parseSettings({ general: report.values });
    this.db
      .insert(settings)
      .values({ key: KEY, value: JSON.stringify(doc) })
      .run();
    return doc;
  }

  /** Parse the stored text; on failure repair field by field. Never writes back. */
  private parseStored(text: string): AppSettings {
    try {
      JSON.parse(text);
      return parseSettings(text);
    } catch {
      return this.repair(text);
    }
  }

  private repair(text: string): AppSettings {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.log('settings: stored document is not valid JSON; using defaults');
      return defaultSettings();
    }
    if (!isObject(parsed)) {
      this.log('settings: stored document is not an object; using defaults');
      return defaultSettings();
    }
    let doc = structuredClone(parsed);
    if (!('version' in doc) && Object.keys(doc).some((k) => GENERAL_KEYS.has(k)))
      doc = moveGeneralKeys(doc);

    for (let round = 0; round < MAX_REPAIR_ROUNDS; round++) {
      const result = AppSettingsSchema.safeParse(doc);
      if (result.success) return result.data;
      const dropped = new Map<string, Set<number>>();
      let changed = false;
      for (const issue of result.error.issues) {
        const path = issue.path.map(String);
        this.log(`settings: replaced ${path.join('.')} (${issue.message}) with default`);
        changed = applyIssue(doc, path, dropped) || changed;
      }
      dropFlagged(doc, dropped);
      if (!changed) break;
    }
    this.log('settings: stored document could not be repaired; using defaults');
    return defaultSettings();
  }
}

/**
 * Removes the field one schema issue points at, so its default applies on the next round.
 * Instance-list entries are only collected in `dropped`. Returns whether `doc` changed.
 */
function applyIssue(doc: Json, path: string[], dropped: Map<string, Set<number>>): boolean {
  const [top, second] = path;
  if (top === undefined) return false;
  if (top === 'general' && second !== undefined && isObject(doc.general)) {
    return delete doc.general[second];
  }
  if (INSTANCE_LISTS.has(top) && second !== undefined && /^\d+$/.test(second)) {
    const set = dropped.get(top) ?? new Set<number>();
    set.add(Number(second));
    dropped.set(top, set);
    return true;
  }
  if (top in doc) {
    delete doc[top];
    return true;
  }
  return false;
}

/** Drops the flagged entries of each instance list in one pass, so the indexes stay valid. */
function dropFlagged(doc: Json, dropped: Map<string, Set<number>>): void {
  for (const [list, indexes] of dropped) {
    const items = doc[list];
    if (Array.isArray(items)) doc[list] = items.filter((_, i) => !indexes.has(i));
  }
}

function moveGeneralKeys(doc: Json): Json {
  const general: Json = {};
  const rest: Json = {};
  for (const [k, v] of Object.entries(doc)) (GENERAL_KEYS.has(k) ? general : rest)[k] = v;
  return { ...rest, general };
}
