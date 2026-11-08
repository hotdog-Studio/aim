import type { SourceDeps, SourceRunner } from '@aim/core/plugins';
import type { AppSettings, SourceInstance } from '@aim/core/settings';
import { dropRootMessage, dropRootProblems } from '../drop-roots.ts';
import { messageOf } from '../errors.ts';
import type { PluginRegistry } from '../plugins/registry.ts';
import type { DropSource } from './drop.ts';
import { entryOf, isEntry } from './entries.ts';
import type { SourceEntry, SourceList } from './entries.ts';
import { FakeSource } from './fake.ts';

/** The instance the environment's drop folder (`AIM_DROP_DIR`) stands for; never stored. */
export const ENV_DROP_INSTANCE = 'env-drop';
/** The camera instance `AIM_PTP=1` adds beside fake cards. */
const FORCED_CAMERA: SourceInstance = { id: 'ptp', type: 'ptp', name: 'Camera', enabled: true, config: {} };

export interface SourceSetDeps {
  /** The source types, built-in and drop-in. */
  registry: PluginRegistry;
  settings(): AppSettings;
  env: NodeJS.ProcessEnv;
  run: SourceRunner;
  log(line: string): void;
  /** Called once for each instance that cannot be used (unknown type, invalid settings, `create()` threw); the others go on. */
  report(message: string): void;
  /** Used instead of the stored instances and the environment's fake cards (`WorkerOptions.sources`). */
  fixed?: SourceList;
  /** Follow the instances: the upload source. */
  after?: SourceEntry[];
}

/** An instance that was built, kept as long as its type and settings stay the same. */
interface Built {
  signature: string;
  entry: SourceEntry;
}

/**
 * The sources the device manager polls, as the settings and the environment say (R156):
 * `AIM_FAKE_DEVICES` replaces the stored instances with the fake cards (and the camera when
 * `AIM_PTP=1`); otherwise every enabled stored instance is built from its type. An instance whose
 * type is unknown, whose settings fail its type's schema or whose `create()` throws is reported once
 * and left out; it never stops the others. `AIM_DROP_DIR` adds a drop folder beside them, and the
 * upload source comes last. Asked again after a settings reload, it keeps the source of every
 * instance whose type and settings did not change, so a card on it is not pulled, and starts and
 * stops the ones that came and went.
 */
export class SourceSet {
  private readonly deps: SourceSetDeps;
  private readonly fixed: SourceEntry[] | undefined;
  private readonly built = new Map<string, Built>();
  /** Instance id → the problem last reported for it (with the settings it had), so one problem is one report. */
  private readonly reported = new Map<string, string>();
  private readonly retired = new WeakSet<SourceEntry>();
  private readonly stopping = new Set<Promise<void>>();
  private fake: SourceEntry | undefined;
  private envDropSource: DropSource | undefined;
  private lastSources: AppSettings['sources'] | undefined;
  private cache: SourceEntry[] = [];
  private started = false;

  constructor(deps: SourceSetDeps) {
    this.deps = deps;
    this.fixed = deps.fixed?.map((item) => (isEntry(item) ? item : entryOf(item)));
  }

  /** The environment's drop folder while `AIM_DROP_DIR` is set; `walkNow()` walks it at once. */
  get drop(): DropSource | undefined {
    this.entries();
    return this.envDropSource;
  }

  /** The sources to poll now. The same array until the settings' `sources` change. */
  entries(): SourceEntry[] {
    const stored = this.deps.settings().sources;
    if (this.lastSources !== stored) {
      this.lastSources = stored;
      this.cache = this.build(stored);
    }
    return this.cache;
  }

  /** Starts the sources that have a life of their own (a drop folder's walker), now and as they are added. */
  start(): void {
    this.entries();
    this.started = true;
    for (const [id, { signature, entry }] of this.built) this.startEntry({ id, name: entry.name, type: entry.source.kind }, signature, entry);
    for (const entry of this.unbuilt()) this.startEntry({ id: entry.instance, name: entry.name, type: entry.source.kind }, '', entry);
  }

  /** The entries no type built (the sources given, the fake cards, the ones that follow): they have lives of their own too (202). */
  private unbuilt(): SourceEntry[] {
    return [...(this.fixed ?? []), ...(this.fake === undefined ? [] : [this.fake]), ...(this.deps.after ?? [])];
  }

  /** Stops them all, and waits for the ones removed meanwhile. Never rejects. */
  async stop(): Promise<void> {
    this.started = false;
    for (const { entry } of this.built.values()) this.retire(entry);
    for (const entry of this.unbuilt()) this.retire(entry);
    await Promise.all(this.stopping);
  }

  private build(stored: AppSettings['sources']): SourceEntry[] {
    const wanted = this.wantedInstances(stored);
    const entries: SourceEntry[] = [];
    if (this.fixed !== undefined) entries.push(...this.fixed);
    else if (this.deps.env.AIM_FAKE_DEVICES) entries.push(this.fakeEntry());
    for (const instance of wanted) {
      const made = this.instance(instance);
      if (made !== undefined) entries.push(made.entry);
    }
    const drop = this.built.get(ENV_DROP_INSTANCE)?.entry.source;
    this.envDropSource = drop === undefined ? undefined : (drop as DropSource);
    entries.push(...(this.deps.after ?? []));
    this.sweep(entries, new Set(wanted.map((i) => i.id)));
    return entries;
  }

  /** What is built from a type: the stored enabled instances, or the forced camera beside fake cards; then the environment's drop folder. */
  private wantedInstances(stored: AppSettings['sources']): SourceInstance[] {
    const { env } = this.deps;
    const wanted: SourceInstance[] = [];
    if (this.fixed === undefined) {
      if (!env.AIM_FAKE_DEVICES) wanted.push(...stored.filter((i) => i.enabled));
      else if (env.AIM_PTP === '1') wanted.push(FORCED_CAMERA);
    }
    const dir = env.AIM_DROP_DIR || undefined;
    if (dir !== undefined) wanted.push({ id: ENV_DROP_INSTANCE, type: 'drop', name: 'Drop folder', enabled: true, config: { dir } });
    return wanted;
  }

  private fakeEntry(): SourceEntry {
    this.fake ??= entryOf(new FakeSource(this.deps.env.AIM_FAKE_DEVICES ?? ''), { name: 'Fake cards' });
    return this.fake;
  }

  /**
   * The instance built from its type, or the earlier build when nothing about it changed (its name
   * follows in place); undefined, reported once, when it cannot be built.
   */
  private instance(instance: SourceInstance): Built | undefined {
    const earlier = this.built.get(instance.id);
    const clashes = this.rootClashes(instance);
    const signature = JSON.stringify([instance.type, instance.config, clashes]);
    if (earlier?.signature === signature) {
      earlier.entry.name = instance.name;
      return earlier;
    }
    if (earlier !== undefined) this.retire(earlier.entry);
    const made = this.create(instance, signature, clashes);
    if (made === undefined) return undefined;
    this.built.set(instance.id, made);
    this.reported.delete(instance.id);
    if (this.started) this.startEntry(instance, signature, made.entry);
    return made;
  }

  private create(instance: SourceInstance, signature: string, clashes: string[]): Built | undefined {
    const { registry, run, log } = this.deps;
    const type = registry.sources.get(instance.type);
    if (type === undefined) {
      this.fail(instance, signature, `unknown source type "${instance.type}"`);
      return undefined;
    }
    const parsed = type.config.safeParse(instance.config);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`).join('; ');
      this.fail(instance, signature, `its settings are not valid (${issues})`);
      return undefined;
    }
    if (clashes.length > 0) {
      // Its exports would come back as cards (spec: Drop source, Edges): left out like a config that fails its schema.
      if (this.fail(instance, signature, clashes.join('; '))) for (const line of clashes) log(`settings: ${line}`);
      return undefined;
    }
    const deps: SourceDeps = { run, log };
    try {
      const source = type.create(instance.id, parsed.data, deps);
      const entry = entryOf(source, { instance: instance.id, name: instance.name, capabilities: type.capabilities });
      // Only the worker's own types get a flow, a start or a stop: the machinery they ask for is not a plugin's to claim,
      // and a drop-in's object may carry a `start` or `stop` of its own that means something else.
      if (!registry.isBuiltin(type)) {
        delete entry.flow;
        delete entry.start;
        delete entry.stop;
      }
      return { signature, entry };
    } catch (e) {
      this.fail(instance, signature, messageOf(e));
      return undefined;
    }
  }

  /** Starts a source with a life of its own; a `start()` that throws is reported once, and the source stays polled without it. */
  private startEntry(instance: Pick<SourceInstance, 'id' | 'name' | 'type'>, signature: string, entry: SourceEntry): void {
    try {
      entry.start?.();
    } catch (e) {
      this.fail(instance, signature, `start failed: ${messageOf(e)}`);
    }
  }

  /** One `system.error` for this instance with these settings and this problem, however often the settings are read. */
  private fail(instance: Pick<SourceInstance, 'id' | 'name' | 'type'>, signature: string, problem: string): boolean {
    const key = `${signature}\0${problem}`;
    if (this.reported.get(instance.id) === key) return false;
    this.reported.set(instance.id, key);
    this.deps.report(`Source "${instance.name}" (${instance.type}): ${problem}`);
    return true;
  }

  /**
   * For a drop instance (the stored ones and the environment's alike): each folder exporter root, enabled
   * or not, that lies in its `dir` or holds it, as the log and the error say it. Nothing for any other type.
   */
  private rootClashes(instance: SourceInstance): string[] {
    const { dir } = instance.config;
    if (instance.type !== 'drop' || typeof dir !== 'string' || dir === '') return [];
    return dropRootProblems(this.deps.settings(), dir).map((problem) => dropRootMessage(problem, dir));
  }

  /** Retires the built entries no longer in use, and forgets the problems of instances that are gone. */
  private sweep(inUse: SourceEntry[], ids: Set<string>): void {
    const used = new Set(inUse);
    for (const [id, { entry }] of this.built) {
      if (used.has(entry)) continue;
      this.retire(entry);
      this.built.delete(id);
    }
    for (const id of this.reported.keys()) if (!ids.has(id)) this.reported.delete(id);
  }

  private retire(entry: SourceEntry): void {
    if (entry.stop === undefined || this.retired.has(entry)) return;
    this.retired.add(entry);
    const stopping = entry.stop().finally(() => this.stopping.delete(stopping));
    this.stopping.add(stopping);
  }
}
