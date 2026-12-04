import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DEFAULT_BODY, DEFAULT_EVENTS, DEFAULT_TITLE } from '@aim/core/notifications';
import type { PluginDescription } from '@aim/core/plugins';
import { AppSettingsSchema, GeneralSettingsSchema, defaultSettings } from '@aim/core/settings';
import type { AppSettings, ExporterInstance, GeneralSettings } from '@aim/core/settings';
import { claimed } from './schema-form.ts';
import {
  TEMPLATE_TOKENS,
  errorLine,
  generalClaims,
  generalFormOf,
  generalFrom,
  inPipelineOrder,
  instanceId,
  issuesOf,
  mergedGroup,
  moved,
  newExporter,
  newNotifier,
  newSource,
  newTransform,
  notifierClaims,
  passwordProblems,
  patchedTransform,
  pipelineClaims,
  pluginFor,
  removedAt,
  savedForm,
  sectionOf,
  sourceClaims,
  structureOf,
  unclaimed,
} from './settings-form.ts';

const plugin = (kind: PluginDescription['kind'], typeId: string, displayName: string, config: z.ZodType): PluginDescription => ({
  kind,
  typeId,
  displayName,
  schema: z.toJSONSchema(config, { io: 'input' }) as Record<string, unknown>,
  producesLocalCopy: false,
  supportsTest: true,
  builtin: true,
});
const folder = plugin('exporter', 'folder', 'Folder', z.object({ root: z.string(), auth: z.object({ user: z.string() }) }));
const immich = plugin('exporter', 'immich', 'Immich', z.object({ url: z.string() }));
const heic = plugin('transformer', 'heic', 'HEIC to JPEG', z.object({ quality: z.number() }));
const ntfy = plugin('notifier', 'ntfy', 'ntfy', z.object({ topic: z.string() }));
const dropSource = plugin('source', 'drop', 'Drop folder', z.object({ dir: z.string().meta({ widget: 'dir' }) }));
const plugins = [folder, immich, heic, ntfy, dropSource];

const exporter = (id: string, order: number, type = 'folder'): ExporterInstance => ({
  id,
  type,
  name: id.toUpperCase(),
  enabled: true,
  order,
  config: {},
});

const doc = (): AppSettings =>
  AppSettingsSchema.parse({
    exporters: [exporter('nas', 0), exporter('old', 1, 'gone')],
    transforms: [{ id: 'jpg', type: 'heic', name: 'JPG' }],
    notifiers: [{ id: 'phone', type: 'ntfy', name: 'Phone' }],
  });

// The general settings the Import behaviour form holds: all but inbox_events, the Notifications section's (R338).
const importBehaviourOf = (general: GeneralSettings): Partial<GeneralSettings> => ({ ...general, inbox_events: undefined });

describe('the Import behaviour form', () => {
  it('holds the general settings with numbers as text, and reads them back', () => {
    const general = defaultSettings().general;
    const form = generalFormOf(general);
    expect(form.poll_interval_s).toBe('3');
    expect(form.thumb_size).toBe('160');
    expect(generalFrom(form)).toEqual(importBehaviourOf(general));
  });

  it('leaves inbox_events out: the Notifications section holds it (R338)', () => {
    const form = generalFormOf({ ...defaultSettings().general, inbox_events: ['card.detected'] });
    expect(form).not.toHaveProperty('inbox_events');
    expect(generalFrom(form)).not.toHaveProperty('inbox_events');
  });

  it('leaves an emptied number out so its default applies, trims the extensions and keeps bad numbers bad', () => {
    const form = { ...generalFormOf(defaultSettings().general), poll_interval_s: ' ', max_concurrent_jobs: '3', thumb_size: 'x', extensions: ' jpg,arw ' };
    const sent = generalFrom(form);
    expect(sent).not.toHaveProperty('poll_interval_s');
    expect(sent.max_concurrent_jobs).toBe(3);
    expect(sent.thumb_size).toBeNaN();
    expect(sent.extensions).toBe('jpg,arw');
  });

  it('holds the upload patience as text and keeps it on the way back, so saving the section never resets it (R252)', () => {
    const general = { ...defaultSettings().general, upload_resume_window_s: 3600 };
    const form = generalFormOf(general);
    expect(form.upload_resume_window_s).toBe('3600');
    expect(generalFrom(form)).toEqual(importBehaviourOf(general));
    expect(generalFrom({ ...form, upload_resume_window_s: '900' }).upload_resume_window_s).toBe(900);
    expect(generalFrom({ ...form, upload_resume_window_s: '' })).not.toHaveProperty('upload_resume_window_s');
    expect(generalClaims()).toContainEqual({ path: 'general.upload_resume_window_s', nested: false });
  });

  it('holds the drop folder settle and rescan times as text and keeps them on the way back (R282)', () => {
    const general = { ...defaultSettings().general, drop_settle_s: 120, drop_rescan_s: 900 };
    const form = generalFormOf(general);
    expect([form.drop_settle_s, form.drop_rescan_s]).toEqual(['120', '900']);
    expect(generalFrom(form)).toEqual(importBehaviourOf(general));
    expect(generalFrom({ ...form, drop_settle_s: '5', drop_rescan_s: '' })).toEqual({
      ...importBehaviourOf(general),
      drop_settle_s: 5,
      drop_rescan_s: undefined,
    });
    expect(generalClaims()).toEqual(
      expect.arrayContaining([
        { path: 'general.drop_settle_s', nested: false },
        { path: 'general.drop_rescan_s', nested: false },
      ]),
    );
  });
});

describe('pipeline order', () => {
  it('sorts each list by order, stably, and leaves the rest alone', () => {
    const settings = { ...doc(), exporters: [exporter('b', 2), exporter('a', 0), exporter('c', 2)] };
    const sorted = inPipelineOrder(settings);
    expect(sorted.exporters.map((e) => e.id)).toEqual(['a', 'b', 'c']);
    expect(sorted.general).toBe(settings.general);
    expect(settings.exporters.map((e) => e.id)).toEqual(['b', 'a', 'c']);
  });

  it('moves an instance and keeps the orders dense', () => {
    const list = [exporter('a', 0), exporter('b', 5), exporter('c', 9)];
    expect(moved(list, 1, 0).map((e) => [e.id, e.order])).toEqual([['b', 0], ['a', 1], ['c', 2]]);
    expect(moved(list, 0, 2).map((e) => [e.id, e.order])).toEqual([['b', 0], ['c', 1], ['a', 2]]);
    expect(moved(list, 0, 3)).toBe(list);
    expect(moved(list, -1, 0)).toBe(list);
    expect(moved(list, 1, 1)).toBe(list);
  });

  it('removes an instance and keeps the orders dense', () => {
    const list = [exporter('a', 0), exporter('b', 1), exporter('c', 2)];
    expect(removedAt(list, 1).map((e) => [e.id, e.order])).toEqual([['a', 0], ['c', 1]]);
    expect(list).toHaveLength(3);
  });

  it('reads which instances stand where, to tell a move from an edit', () => {
    const lists = { transforms: doc().transforms, exporters: doc().exporters };
    expect(structureOf(lists)).toBe(structureOf({ ...lists, exporters: lists.exporters.map((e) => ({ ...e, name: 'x' })) }));
    expect(structureOf(lists)).not.toBe(structureOf({ ...lists, exporters: moved(lists.exporters, 1, 0) }));
  });
});

describe('new instances', () => {
  it('names an instance after its type with six random hex digits', () => {
    expect(instanceId('immich', () => new Uint8Array([0, 0xab, 0x0f]))).toBe('immich-00ab0f');
    expect(instanceId('folder')).toMatch(/^folder-[0-9a-f]{6}$/);
  });

  it('adds an exporter, a transform and a notifier with their defaults, last in order', () => {
    const list = [exporter('a', 0), exporter('b', 4)];
    expect(newExporter(immich, list)).toEqual({
      id: expect.stringMatching(/^immich-[0-9a-f]{6}$/),
      type: 'immich',
      name: 'Immich',
      enabled: true,
      order: 5,
      config: {},
    });
    expect(newExporter(immich, []).order).toBe(0);
    expect(newTransform(heic, [])).toEqual({
      id: expect.stringMatching(/^heic-[0-9a-f]{6}$/),
      type: 'heic',
      name: 'HEIC to JPEG',
      enabled: true,
      order: 0,
      config: {},
      apply_to: { kinds: ['photo', 'video'] },
      keep_original: true,
    });
    const notifier = newNotifier(ntfy);
    expect(notifier).toEqual({
      id: expect.stringMatching(/^ntfy-[0-9a-f]{6}$/),
      type: 'ntfy',
      name: 'ntfy',
      enabled: true,
      events: DEFAULT_EVENTS,
      title: DEFAULT_TITLE,
      body: DEFAULT_BODY,
      config: {},
    });
    expect(notifier.events).not.toBe(DEFAULT_EVENTS);
    expect(AppSettingsSchema.safeParse({ notifiers: [notifier], transforms: [newTransform(heic, [])] }).success).toBe(true);
  });

  it('adds a source enabled, named after its type, with an empty config and no order', () => {
    const source = newSource(dropSource);
    expect(source).toEqual({ id: expect.stringMatching(/^drop-[0-9a-f]{6}$/), type: 'drop', name: 'Drop folder', enabled: true, config: {} });
    expect(AppSettingsSchema.safeParse({ sources: [source] }).success).toBe(true);
  });

  it('finds the plugin of a type by kind', () => {
    expect(pluginFor(plugins, 'exporter', 'immich')).toBe(immich);
    expect(pluginFor(plugins, 'notifier', 'immich')).toBeUndefined();
  });
});

describe('savedForm', () => {
  const secret = z.string().meta({ secret: true });
  const photos = plugin('exporter', 'immich', 'Immich', z.object({ url: z.string(), api_key: secret }));
  const gotify = plugin('notifier', 'gotify', 'Gotify', z.object({ url: z.string(), auth: z.object({ token: secret }) }));
  const raw = plugin('transformer', 'raw', 'RAW', z.object({ license: secret }));
  const sent = (): AppSettings =>
    AppSettingsSchema.parse({
      exporters: [
        { id: 'photos', type: 'immich', name: 'Photos', config: { url: 'http://immich.lan', api_key: 'typed-key-wxyz' } },
        { id: 'kept', type: 'immich', name: 'Kept', config: { url: 'http://b.lan', api_key: '••••1a2b' } },
        { id: 'old', type: 'gone', name: 'Old', config: { token: 'tok-9876', port: 1 } },
      ],
      transforms: [{ id: 'dng', type: 'raw', name: 'DNG', config: { license: 'lic-5678' } }],
      notifiers: [{ id: 'phone', type: 'gotify', name: 'Phone', config: { url: 'https://g.lan', auth: { token: 'abc' } } }],
    });

  it('masks each saved secret as the server shows it; every other value stays as sent', () => {
    const saved = savedForm(sent(), [photos, gotify, raw]);
    expect(saved.exporters.map((e) => e.config)).toEqual([
      { url: 'http://immich.lan', api_key: '••••wxyz' },
      { url: 'http://b.lan', api_key: '••••1a2b' }, // a mask stays itself
      { token: '••••9876', port: 1 }, // a type the worker does not describe: every string (R51)
    ]);
    expect(saved.transforms[0]!.config).toEqual({ license: '••••5678' });
    expect(saved.notifiers[0]!.config).toEqual({ url: 'https://g.lan', auth: { token: '••••' } });
    expect({ ...saved, exporters: [], transforms: [], notifiers: [] }).toEqual({ ...sent(), exporters: [], transforms: [], notifiers: [] });
  });

  it('masks a source secret by its type schema too', () => {
    const remote = plugin('source', 'remote', 'Remote', z.object({ host: z.string(), password: secret }));
    const withSource = AppSettingsSchema.parse({
      sources: [{ id: 'nas', type: 'remote', name: 'Studio NAS', config: { host: 'nas.lan', password: 'pw-secret-1234' } }],
    });
    expect(savedForm(withSource, [remote]).sources[0]!.config).toEqual({ host: 'nas.lan', password: '••••1234' });
  });

  it('leaves the sent document alone', () => {
    const doc = sent();
    savedForm(doc, [photos, gotify, raw]);
    expect(doc).toEqual(sent());
  });
});

describe('errors', () => {
  it('reads the section a path belongs to', () => {
    expect(sectionOf('general.poll_interval_s')).toBe('general');
    expect(sectionOf('exporters.0.config.root')).toBe('pipeline');
    expect(sectionOf('transforms.1.name')).toBe('pipeline');
    expect(sectionOf('notifiers.0.events.1')).toBe('notifiers');
    expect(sectionOf('sources.0.config.dir')).toBe('sources');
    expect(sectionOf('sources.1.name')).toBe('sources');
    expect(sectionOf('general.inbox_events')).toBe('notifiers');
    expect(sectionOf('general.inbox_events.1')).toBe('notifiers');
    expect(sectionOf('general.inbox_eventsx')).toBe('general');
    expect(sectionOf('version')).toBeUndefined();
    expect(sectionOf('')).toBeUndefined();
  });

  it('claims the group fields of a transform whose type takes groups, and of no other (R538)', () => {
    const grouped = { ...plugin('transformer', 'timelapse', 'Timelapse', z.object({})), groups: { by: 'sequence', min_files: 24 } } satisfies PluginDescription;
    const instance = { ...doc().transforms[0]!, type: 'timelapse' };
    const claims = pipelineClaims({ transforms: [instance], exporters: [] }, [grouped]).map((c) => c.path);
    expect(claims).toEqual(expect.arrayContaining(['by', 'max_gap_s', 'min_files', 'same_camera'].map((k) => `transforms.0.group.${k}`)));
    const plain = pipelineClaims(doc(), plugins).map((c) => c.path);
    expect(plain.some((p) => p.includes('.group.'))).toBe(false);
  });

  it('sets and unsets group settings one key at a time, none left meaning none (R538)', () => {
    expect(mergedGroup(undefined, { by: 'folder' })).toEqual({ by: 'folder' });
    expect(mergedGroup({ by: 'folder', min_files: 5 }, { max_gap_s: 3 })).toEqual({ by: 'folder', min_files: 5, max_gap_s: 3 });
    expect(mergedGroup({ by: 'folder', min_files: 5 }, { min_files: undefined })).toEqual({ by: 'folder' });
    expect(mergedGroup({ max_gap_s: 3 }, { max_gap_s: undefined })).toBeUndefined();
    expect(mergedGroup({ same_camera: false }, { same_camera: true })).toEqual({ same_camera: true });
  });

  it('applies a patch to a transform and drops an unset group key, so a saved document never carries one', () => {
    const base = newTransform(heic, []);
    const grouped = patchedTransform(base, { group: { by: 'bracket' } });
    expect(grouped.group).toEqual({ by: 'bracket' });
    const cleared = patchedTransform(grouped, { group: undefined });
    expect('group' in cleared).toBe(false);
    expect(patchedTransform(grouped, { keep_original: false })).toEqual({ ...grouped, keep_original: false });
    expect(newTransform(heic, [])).not.toHaveProperty('group');
  });

  it('turns schema issues into dotted field errors', () => {
    const parsed = AppSettingsSchema.safeParse({ general: { poll_interval_s: 99 }, exporters: [{ id: 'x' }] });
    expect(parsed.success).toBe(false);
    expect(issuesOf(parsed.error!).map((e) => e.path)).toEqual(['general.poll_interval_s', 'exporters.0.type', 'exporters.0.name']);
  });

  it('claims every field each section shows', () => {
    expect(generalClaims()).toContainEqual({ path: 'general.thumb_size', nested: false });
    const settings = doc();
    const pipeline = pipelineClaims(settings, plugins);
    expect(pipeline).toEqual(
      expect.arrayContaining([
        { path: 'transforms.0.name', nested: false },
        { path: 'transforms.0.config.quality', nested: true },
        { path: 'transforms.0.apply_to.kinds', nested: true },
        { path: 'transforms.0.apply_to.extensions', nested: true },
        { path: 'transforms.0.keep_original', nested: false },
        { path: 'exporters.0.config.root', nested: true },
        { path: 'exporters.0.config.auth', nested: false },
        { path: 'exporters.0.config.auth.user', nested: true },
        { path: 'exporters.1.type', nested: false },
      ]),
    );
    // An unknown type shows its config read-only: nothing under it is claimed.
    expect(pipeline.some((c) => c.path.startsWith('exporters.1.config'))).toBe(false);
    expect(notifierClaims(settings.notifiers, plugins)).toEqual(
      expect.arrayContaining([
        { path: 'notifiers.0.events', nested: true },
        { path: 'notifiers.0.title', nested: false },
        { path: 'notifiers.0.body', nested: false },
        { path: 'notifiers.0.config.topic', nested: true },
      ]),
    );
  });

  it('claims a source name, type and the fields of its type config; an unknown type config is read-only', () => {
    const sources = [
      { id: 'inbox', type: 'drop', name: 'Inbox', enabled: true, config: {} },
      { id: 'gone', type: 'gone', name: 'Gone', enabled: true, config: {} },
    ];
    const claims = sourceClaims(sources, plugins);
    expect(claims).toEqual(
      expect.arrayContaining([
        { path: 'sources.0.name', nested: false },
        { path: 'sources.0.type', nested: false },
        { path: 'sources.0.config.dir', nested: true },
        { path: 'sources.1.type', nested: false },
      ]),
    );
    expect(claims.some((c) => c.path.startsWith('sources.1.config'))).toBe(false);
  });

  it('claims every general key in exactly one section, the section its errors belong to; inbox_events is the Notifications section\'s (R338)', () => {
    const settings = doc();
    const sections = {
      general: generalClaims(),
      pipeline: pipelineClaims(settings, plugins),
      notifiers: notifierClaims(settings.notifiers, plugins),
    };
    for (const key of Object.keys(GeneralSettingsSchema.shape)) {
      const path = `general.${key}`;
      const owners = Object.entries(sections).filter(([, claims]) => claimed(claims, path)).map(([name]) => name);
      expect({ path, owners }).toEqual({ path, owners: [sectionOf(path)] });
    }
    // The "AIM" row stands above the instances, so it is claimed with no notifier at all; an unknown event in it too.
    expect(notifierClaims([], plugins)).toEqual([{ path: 'general.inbox_events', nested: true }]);
    expect(claimed(notifierClaims([], plugins), 'general.inbox_events.1')).toBe(true);
    expect(claimed(generalClaims(), 'general.inbox_events')).toBe(false);
  });

  it('leaves an inbox_events error to the Notifications section, not Import behaviour', () => {
    const errors = [{ path: 'general.inbox_events.1', message: 'Invalid option' }];
    expect(unclaimed(errors, 'notifiers', notifierClaims([], plugins))).toEqual([]);
    expect(unclaimed(errors, 'general', generalClaims())).toEqual(errors);
  });

  it("leaves for the summary what the saving section does not show at a field", () => {
    const errors = [
      { path: 'exporters.0.config.root', message: 'Does not exist' },
      { path: 'exporters.0.config.reject', message: 'rejected' },
      { path: 'exporters.1.type', message: 'Unknown exporter type "gone"' },
      { path: 'general.poll_interval_s', message: 'Too big' },
    ];
    const settings = doc();
    expect(unclaimed(errors, 'pipeline', pipelineClaims(settings, plugins))).toEqual([errors[1], errors[3]]);
    expect(unclaimed(errors, 'general', generalClaims())).toEqual(errors.slice(0, 3));
  });

  it("names the instance an error belongs to in the summary", () => {
    const settings = doc();
    expect(errorLine({ path: 'exporters.1.type', message: 'Unknown exporter type "gone"' }, settings)).toBe(
      'OLD · type: Unknown exporter type "gone"',
    );
    expect(errorLine({ path: 'exporters.0.config.reject', message: 'rejected' }, settings)).toBe('NAS · reject: rejected');
    expect(errorLine({ path: 'notifiers.0', message: 'Invalid' }, settings)).toBe('Phone: Invalid');
    expect(errorLine({ path: 'sources.0.config.dir', message: 'Required' }, { ...settings, sources: [{ id: 's', type: 'drop', name: 'Studio NAS', enabled: true, config: {} }] })).toBe(
      'Studio NAS · dir: Required',
    );
    expect(errorLine({ path: 'exporters.7.name', message: 'Empty' }, settings)).toBe('exporters.7.name: Empty');
    expect(errorLine({ path: 'general.poll_interval_s', message: 'Too big' }, settings)).toBe('general.poll_interval_s: Too big');
    expect(errorLine({ path: '', message: 'Invalid document' }, settings)).toBe('Invalid document');
  });
});

describe('passwordProblems', () => {
  it('asks for the current password, 8 characters, and a matching confirmation', () => {
    expect(passwordProblems({ current: 'old-pass', next: 'long-enough', confirm: 'long-enough' })).toEqual({});
    expect(passwordProblems({ current: '', next: 'short', confirm: 'other' })).toEqual({
      current: 'Enter your current password',
      next: 'Use at least 8 characters',
    });
    expect(passwordProblems({ current: 'old-pass', next: '12345678', confirm: '1234567' })).toEqual({
      confirm: 'The passwords do not match',
    });
  });

  it('asks for no current password from the app window, which sends none', () => {
    expect(passwordProblems({ current: '', next: 'long-enough', confirm: 'long-enough' }, false)).toEqual({});
    expect(passwordProblems({ current: '', next: 'short', confirm: 'other' }, false)).toEqual({ next: 'Use at least 8 characters' });
  });
});

it('lists the tokens a notification template accepts', () => {
  expect(TEMPLATE_TOKENS).toEqual(expect.arrayContaining(['{card}', '{files_done}', '{size}', '{duration}', '{job_url}']));
});
