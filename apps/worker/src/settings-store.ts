import { eq } from 'drizzle-orm';
import { settings } from '@aim/core/db';
import type { Db } from '@aim/core/db';
import { normaliseSettings, parseSettings, settingsFromEnvReport } from '@aim/core/settings';
import type { AppSettings, ExporterInstance } from '@aim/core/settings';

const KEY = 'app';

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

  /**
   * First run: defaults plus env, inserted as the settings row unless one appeared since the
   * read (the web saved in between); the row is then read back so that save wins.
   */
  private seed(): AppSettings {
    const report = settingsFromEnvReport(this.env);
    for (const r of report.rejected) {
      this.log(`settings: ignoring ${r.env}=${JSON.stringify(r.value)} (${r.message})`);
    }
    for (const a of report.accepted) this.log(`settings: ${a.env}=${JSON.stringify(a.value)} ${a.message}`);
    const doc = parseSettings({ general: report.values });
    this.db
      .insert(settings)
      .values({ key: KEY, value: JSON.stringify(doc) })
      .onConflictDoNothing()
      .run();
    const row = this.db.select().from(settings).where(eq(settings.key, KEY)).get();
    return row ? this.parseStored(row.value) : doc;
  }

  /** Parse the stored text, repairing it field by field and logging each repair. Never writes back. */
  private parseStored(text: string): AppSettings {
    const { settings: parsed, replaced } = normaliseSettings(text);
    for (const line of replaced) this.log('settings: ' + line);
    return parsed;
  }
}
