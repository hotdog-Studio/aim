import { DEFAULT_BODY, DEFAULT_EVENTS, DEFAULT_TITLE, jobTokens } from '@aim/core/notifications';
import type { PluginDescription, PluginKind } from '@aim/core/plugins';
import { UNKNOWN_CONFIG_SCHEMA, maskConfig } from '@aim/core/secrets';
import type {
  AppSettings,
  ExporterInstance,
  GeneralSettings,
  GroupSettings,
  NotifierInstance,
  SourceInstance,
  TransformInstance,
} from '@aim/core/settings';
import type { FieldError } from '@aim/core/util';
import { claimed, numberFromText, schemaClaims } from './schema-form.ts';
import type { Claim } from './schema-form.ts';

/** The Settings sections that save the document; each owns the paths under its lists. */
export type SectionName = 'general' | 'sources' | 'pipeline' | 'notifiers';
export type PipelineLists = Pick<AppSettings, 'transforms' | 'exporters'>;
type InstanceLists = Pick<AppSettings, 'exporters' | 'transforms' | 'notifiers' | 'sources'>;

// ── Import behaviour ─────────────────────────────────────────────────────────

const FLAGS = ['auto_import', 'require_dcim', 'unmount_when_done', 'ask_on_new_card', 'thumbnails'] as const;
const NUMBERS = ['poll_interval_s', 'max_concurrent_jobs', 'thumb_size', 'drop_settle_s', 'drop_rescan_s', 'upload_resume_window_s'] as const;
export type GeneralFlag = (typeof FLAGS)[number];
export type GeneralNumber = (typeof NUMBERS)[number];

/** The Import behaviour form: the general settings, numbers as the text typed. */
export type GeneralForm = Record<GeneralFlag, boolean> & Record<GeneralNumber, string> & { extensions: string };

export function generalFormOf(general: GeneralSettings): GeneralForm {
  return {
    auto_import: general.auto_import,
    require_dcim: general.require_dcim,
    unmount_when_done: general.unmount_when_done,
    ask_on_new_card: general.ask_on_new_card,
    thumbnails: general.thumbnails,
    extensions: general.extensions,
    poll_interval_s: String(general.poll_interval_s),
    max_concurrent_jobs: String(general.max_concurrent_jobs),
    thumb_size: String(general.thumb_size),
    drop_settle_s: String(general.drop_settle_s),
    drop_rescan_s: String(general.drop_rescan_s),
    upload_resume_window_s: String(general.upload_resume_window_s),
  };
}

/**
 * The general settings the form holds: extensions trimmed, and the numbers read as a plugin
 * config's are (`numberFromText`): an emptied one left out so its default applies, one that
 * does not parse kept as NaN for the schema to refuse.
 */
export function generalFrom(form: GeneralForm): Partial<GeneralSettings> {
  const general: Partial<GeneralSettings> = {};
  for (const key of FLAGS) general[key] = form[key];
  general.extensions = form.extensions.trim();
  for (const key of NUMBERS) {
    const n = numberFromText(form[key]);
    if (n !== undefined) general[key] = n;
  }
  return general;
}

// ── Pipeline and instances ───────────────────────────────────────────────────

const KIND_OF = { exporters: 'exporter', transforms: 'transformer', notifiers: 'notifier', sources: 'source' } as const;

/** The plugin that describes `type` for `kind`, if one does. */
export function pluginFor(plugins: readonly PluginDescription[], kind: PluginKind, type: string): PluginDescription | undefined {
  return plugins.find((p) => p.kind === kind && p.typeId === type);
}

/**
 * `sent`, a document the server has just saved, as the page holds it from then on: each
 * instance's secrets masked by its type's schema, as GET /api/settings shows them (a type the
 * worker does not describe: every string, R51). A secret typed for that save is stored, so its
 * field shows the stored mask until the next one (R86). Every other value stays as sent.
 */
export function savedForm(sent: AppSettings, plugins: readonly PluginDescription[]): AppSettings {
  const masked = <T extends { type: string; config: Record<string, unknown> }>(list: T[], kind: PluginKind): T[] =>
    list.map((i) => ({ ...i, config: maskConfig(i.config, pluginFor(plugins, kind, i.type)?.schema ?? UNKNOWN_CONFIG_SCHEMA) }));
  return {
    ...sent,
    exporters: masked(sent.exporters, KIND_OF.exporters),
    transforms: masked(sent.transforms, KIND_OF.transforms),
    notifiers: masked(sent.notifiers, KIND_OF.notifiers),
    sources: masked(sent.sources, KIND_OF.sources),
  };
}

const byOrder = <T extends { order: number }>(list: T[]): T[] => list.toSorted((a, b) => a.order - b.order);

/** The settings with the exporters and transforms in pipeline order (list order between equal orders). */
export function inPipelineOrder(settings: AppSettings): AppSettings {
  return { ...settings, exporters: byOrder(settings.exporters), transforms: byOrder(settings.transforms) };
}

const renumbered = <T extends { order: number }>(list: T[]): T[] =>
  list.map((item, i) => (item.order === i ? item : { ...item, order: i }));

/** `list` with the instance at `from` moved to `to`, orders dense (0..n-1); the list itself when nothing moves. */
export function moved<T extends { order: number }>(list: T[], from: number, to: number): T[] {
  const inRange = (i: number): boolean => i >= 0 && i < list.length;
  if (from === to || !inRange(from) || !inRange(to)) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return renumbered(next);
}

/** `list` without the instance at `index`, orders dense. */
export function removedAt<T extends { order: number }>(list: T[], index: number): T[] {
  return renumbered(list.filter((_, i) => i !== index));
}

/** Which instance stands at which index of each list: it changes on a move, an add or a remove, not on an edit. */
export function structureOf(lists: Readonly<Record<string, ReadonlyArray<{ id: string }>>>): string {
  return JSON.stringify(Object.entries(lists).map(([list, items]) => [list, items.map((i) => i.id)]));
}

const randomBytes = (): Uint8Array => crypto.getRandomValues(new Uint8Array(3));

/** A new instance id: the type, a dash and six random hex digits (`immich-3fa2c1`). */
export function instanceId(typeId: string, random: () => Uint8Array = randomBytes): string {
  const hex = [...random()].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${typeId}-${hex}`;
}

const nextOrder = (list: ReadonlyArray<{ order: number }>): number =>
  list.reduce((max, item) => Math.max(max, item.order + 1), 0);

/** A new enabled exporter of `plugin`'s type, named after it, last in the pipeline, with an empty config. */
export function newExporter(plugin: PluginDescription, list: readonly ExporterInstance[]): ExporterInstance {
  return { id: instanceId(plugin.typeId), type: plugin.typeId, name: plugin.displayName, enabled: true, order: nextOrder(list), config: {} };
}

/** A new transform, as newExporter, applied to photos and videos and keeping the originals. */
export function newTransform(plugin: PluginDescription, list: readonly TransformInstance[]): TransformInstance {
  return { ...newExporter(plugin, list), apply_to: { kinds: ['photo', 'video'] }, keep_original: true };
}

/**
 * A transform's group settings with `patch` applied (R538): a key patched to undefined is unset (the type's default applies),
 * and no key left means no group settings at all.
 */
export function mergedGroup(group: GroupSettings | undefined, patch: GroupSettings): GroupSettings | undefined {
  const next = Object.fromEntries(Object.entries({ ...group, ...patch }).filter(([, v]) => v !== undefined)) as GroupSettings;
  return Object.keys(next).length === 0 ? undefined : next;
}

/** A transform with `patch` applied; a patched `group` of undefined removes the key, so a saved document never carries `group: undefined`. */
export function patchedTransform<T extends TransformInstance>(instance: T, patch: Partial<TransformInstance>): T {
  const next: T = { ...instance, ...patch };
  if (next.group === undefined) delete next.group;
  return next;
}

/** A new enabled notifier with the default events, title and body. */
export function newNotifier(plugin: PluginDescription): NotifierInstance {
  return {
    id: instanceId(plugin.typeId),
    type: plugin.typeId,
    name: plugin.displayName,
    enabled: true,
    events: [...DEFAULT_EVENTS],
    title: DEFAULT_TITLE,
    body: DEFAULT_BODY,
    config: {},
  };
}

/** A new enabled source instance of `plugin`'s type, named after it, with an empty config (a source has no order, R472). */
export function newSource(plugin: PluginDescription): SourceInstance {
  return { id: instanceId(plugin.typeId), type: plugin.typeId, name: plugin.displayName, enabled: true, config: {} };
}

/** The tokens a notification title or body may use: those of `jobTokens`, braced. */
export const TEMPLATE_TOKENS: readonly string[] = Object.keys(jobTokens({ name: 'job.finished', at: '' })).map(
  (key) => `{${key}}`,
);

// ── Account ──────────────────────────────────────────────────────────────────

export interface PasswordForm {
  current: string;
  next: string;
  confirm: string;
}

/** What is wrong with a password change before it is sent, per field (8 characters, as the server's rule). The app window gives no current password (`needCurrent` false). */
export function passwordProblems(form: PasswordForm, needCurrent = true): Partial<Record<keyof PasswordForm, string>> {
  const problems: Partial<Record<keyof PasswordForm, string>> = {};
  if (needCurrent && form.current === '') problems.current = 'Enter your current password';
  if (form.next.length < 8) problems.next = 'Use at least 8 characters';
  else if (form.confirm !== form.next) problems.confirm = 'The passwords do not match';
  return problems;
}

// ── Errors ───────────────────────────────────────────────────────────────────

/** The general key the Notifications section shows (its "AIM" row), not Import behaviour (R338). */
const INBOX_EVENTS = 'general.inbox_events';

/** The section that owns a dotted error path: by its first segment, but `general.inbox_events` is the Notifications section's. */
export function sectionOf(path: string): SectionName | undefined {
  const head = path.split('.')[0];
  if (path === INBOX_EVENTS || path.startsWith(`${INBOX_EVENTS}.`)) return 'notifiers';
  if (head === 'general') return 'general';
  if (head === 'exporters' || head === 'transforms') return 'pipeline';
  if (head === 'notifiers') return 'notifiers';
  if (head === 'sources') return 'sources';
  return undefined;
}

/** Schema issues as the field errors the API answers: dotted paths. */
export function issuesOf(error: { issues: ReadonlyArray<{ path: readonly PropertyKey[]; message: string }> }): FieldError[] {
  return error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message }));
}

/** The fields Import behaviour shows: every general key but `inbox_events`, which is the Notifications section's. */
export function generalClaims(): Claim[] {
  return [...FLAGS, 'extensions', ...NUMBERS].map((key) => ({ path: `general.${key}`, nested: false }));
}

/** An instance row's own fields, and its config's when its type is known (an unknown one is read-only). */
function instanceClaims(prefix: string, plugin: PluginDescription | undefined, registered: readonly string[]): Claim[] {
  const own = [
    { path: `${prefix}.name`, nested: false },
    { path: `${prefix}.type`, nested: false },
  ];
  return plugin ? [...own, ...schemaClaims(plugin.schema, `${prefix}.config`, registered)] : own;
}

/** The group settings a transform type that takes groups shows (R538). */
const GROUP_KEYS = ['by', 'max_gap_s', 'min_files', 'same_camera'] as const;

/** The fields the pipeline shows, transforms then exporters. */
export function pipelineClaims(lists: PipelineLists, plugins: readonly PluginDescription[], registered: readonly string[] = []): Claim[] {
  const transforms = lists.transforms.flatMap((t, i) => [
    ...instanceClaims(`transforms.${i}`, pluginFor(plugins, KIND_OF.transforms, t.type), registered),
    { path: `transforms.${i}.apply_to.kinds`, nested: true },
    { path: `transforms.${i}.apply_to.extensions`, nested: true },
    { path: `transforms.${i}.keep_original`, nested: false },
    // The group fields are shown for a type that takes groups, and for it alone.
    ...(pluginFor(plugins, KIND_OF.transforms, t.type)?.groups === undefined
      ? []
      : GROUP_KEYS.map((key) => ({ path: `transforms.${i}.group.${key}`, nested: false }))),
  ]);
  const exporters = lists.exporters.flatMap((e, i) =>
    instanceClaims(`exporters.${i}`, pluginFor(plugins, KIND_OF.exporters, e.type), registered),
  );
  return [...transforms, ...exporters];
}

/** The fields the Sources section shows: each instance's name and type, and its type's config fields. */
export function sourceClaims(sources: readonly SourceInstance[], plugins: readonly PluginDescription[], registered: readonly string[] = []): Claim[] {
  return sources.flatMap((s, i) => instanceClaims(`sources.${i}`, pluginFor(plugins, KIND_OF.sources, s.type), registered));
}

/** The fields the Notifications section shows: the events the page keeps (its "AIM" row, R338), then each notifier's form. */
export function notifierClaims(
  notifiers: readonly NotifierInstance[],
  plugins: readonly PluginDescription[],
  registered: readonly string[] = [],
): Claim[] {
  const instances = notifiers.flatMap((n, i) => [
    ...instanceClaims(`notifiers.${i}`, pluginFor(plugins, KIND_OF.notifiers, n.type), registered),
    { path: `notifiers.${i}.events`, nested: true },
    { path: `notifiers.${i}.title`, nested: false },
    { path: `notifiers.${i}.body`, nested: false },
  ]);
  return [{ path: INBOX_EVENTS, nested: true }, ...instances];
}

/** The errors `section` cannot show at a field: another section's, or a path none of its fields claims. */
export function unclaimed(errors: readonly FieldError[], section: SectionName, claims: readonly Claim[]): FieldError[] {
  return errors.filter((e) => sectionOf(e.path) !== section || !claimed(claims, e.path));
}

const INSTANCE_PATH = /^(exporters|transforms|notifiers|sources)\.(\d+)(?:\.(.+))?$/;

/**
 * A summary line for an error: an instance's by its name (`NAS · reject: rejected`, `config.`
 * left out), anything else by its path.
 */
export function errorLine(error: FieldError, doc: InstanceLists): string {
  const match = INSTANCE_PATH.exec(error.path);
  const instance = match ? doc[match[1] as keyof InstanceLists][Number(match[2])] : undefined;
  if (match && instance) {
    const rest = match[3]?.replace(/^config\./, '');
    return rest ? `${instance.name} · ${rest}: ${error.message}` : `${instance.name}: ${error.message}`;
  }
  return error.path ? `${error.path}: ${error.message}` : error.message;
}
