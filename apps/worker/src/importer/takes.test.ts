import type { ExporterInstance } from '@aim/core/settings';
import type { ExporterType } from '@aim/core/plugins';
import { z } from 'zod';
import { PluginRegistry } from '../plugins/registry.ts';
import type { ScannedFile } from '../scan.ts';
import { instancesTaking, skipUntaken, soleTakerKinds } from './takes.ts';

/** A type whose takes depends on its config, as the media-server exporter's does (R597). */
const byConfig: ExporterType<z.ZodObject<{ photos: z.ZodDefault<z.ZodBoolean> }>> = {
  pluginKind: 'exporter',
  typeId: 'by-config',
  displayName: 'By config',
  config: z.object({ photos: z.boolean().default(false) }),
  takes: (config) => (config.photos ? ['photo', 'video'] : ['video']),
  create: () => ({ validate: async () => [], export: async function* () {} }),
};
const fixed: ExporterType = { ...byConfig, typeId: 'fixed', config: z.object({}), takes: ['photo', 'video', 'audio'] } as unknown as ExporterType;

const registry = new PluginRegistry();
registry.register(byConfig as unknown as ExporterType);
registry.register(fixed);

const instance = (id: string, type: string, config: Record<string, unknown> = {}): ExporterInstance => ({ id, type, name: id, enabled: true, order: 0, config });
const scanned = (kind: ScannedFile['kind']): ScannedFile =>
  ({ relpath: `DCIM/X.${kind}`, kind, classification: { status: 'pending' } }) as unknown as ScannedFile;

describe('instancesTaking with a takes function (R597)', () => {
  it("passes each instance's parsed config: photos off takes videos only, photos on takes both", () => {
    const instances = [instance('videos', 'by-config'), instance('both', 'by-config', { photos: true }), instance('nas', 'fixed')];
    expect([
      instancesTaking(instances, registry, 'photo'),
      instancesTaking(instances, registry, 'video'),
      instancesTaking(instances, registry, 'audio'),
    ]).toEqual([['both', 'nas'], ['videos', 'both', 'nas'], ['nas']]);
  });

  it('parses an instance’s config once however many files ask, and never for a type whose takes is a list', () => {
    const parse = vi.spyOn(byConfig.config, 'safeParse');
    const fixedParse = vi.spyOn(fixed.config, 'safeParse');
    const instances = [instance('videos', 'by-config'), instance('nas', 'fixed')];
    const answers = Array.from({ length: 500 }, () => instancesTaking(instances, registry, 'video'));
    expect(answers.every((a) => a.join() === 'videos,nas')).toBe(true);
    expect([parse.mock.calls.length, fixedParse.mock.calls.length]).toEqual([1, 0]);
    parse.mockRestore();
    fixedParse.mockRestore();
  });

  it('gives an instance whose config does not parse the default kinds, so it still fails with its own message', () => {
    expect(instancesTaking([instance('bad', 'by-config', { photos: 'sometimes' })], registry, 'photo')).toEqual(['bad']);
  });

  it('skips a photo as not_taken when the only instance has photos off, and keeps it when another takes it', () => {
    const photo = scanned('photo');
    const [only] = skipUntaken([photo], [instance('videos', 'by-config')], registry);
    const [shared] = skipUntaken([photo], [instance('videos', 'by-config'), instance('both', 'by-config', { photos: true })], registry);
    expect([only!.classification, shared!.classification]).toEqual([{ status: 'skipped', reason: 'not_taken' }, { status: 'pending' }]);
  });
});

describe('soleTakerKinds (R704)', () => {
  const audioOnly: ExporterType = { ...fixed, typeId: 'audio-only', takes: ['audio'] } as unknown as ExporterType;
  const withAudio = new PluginRegistry();
  withAudio.register(byConfig as unknown as ExporterType);
  withAudio.register(fixed);
  withAudio.register(audioOnly);

  it('is every kind a lone instance takes', () => {
    const nas = instance('nas', 'fixed');
    expect(soleTakerKinds(nas, [nas], withAudio)).toEqual(['photo', 'video', 'audio']);
  });

  it('is none of the kinds another instance also takes', () => {
    const nas = instance('nas', 'fixed');
    expect(soleTakerKinds(nas, [nas, instance('other', 'fixed')], withAudio)).toEqual([]);
  });

  it('leaves out only the kinds the others take: an audio-only destination beside it takes audio', () => {
    const nas = instance('nas', 'fixed');
    expect(soleTakerKinds(nas, [nas, instance('rec', 'audio-only')], withAudio)).toEqual(['photo', 'video']);
    expect(soleTakerKinds(instance('rec', 'audio-only'), [nas, instance('rec', 'audio-only')], withAudio)).toEqual([]);
  });

  it('counts an instance of an unknown type as taking the default kinds, so it keeps the originals where they are', () => {
    const nas = instance('nas', 'fixed');
    expect(soleTakerKinds(nas, [nas, instance('gone', 'removed-plugin')], withAudio)).toEqual(['audio']);
  });
});
