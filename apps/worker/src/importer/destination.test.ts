import { z } from 'zod';
import type { ExporterType } from '@aim/core/plugins';
import type { ExporterInstance } from '@aim/core/settings';
import { builtinRegistry } from '../plugins/load.ts';
import { destinationOf, identityOf } from './destination.ts';

const instance = (id: string, type: string, config: Record<string, unknown> = {}): ExporterInstance =>
  ({ id, type, name: id, order: 0, enabled: true, config }) as ExporterInstance;

/** A drop-in exporter that keeps bytes: a vault with a path, a token (secret) and a list of tags, one of which is a secret key. */
const vault: ExporterType = {
  pluginKind: 'exporter',
  typeId: 'vault',
  displayName: 'Vault',
  config: z.object({
    path: z.string(),
    token: z.string().meta({ secret: true }),
    options: z.object({ level: z.number().default(1), password: z.string().meta({ secret: true }).optional() }).default({ level: 1 }),
    peers: z.array(z.string().meta({ secret: true })).default([]),
  }),
  keepsBytes: true,
  create: () => ({ validate: async () => [], export: async function* () {} }),
};

const registry = (() => {
  const reg = builtinRegistry();
  reg.register(vault);
  return reg;
})();

const identity = (type: string, config: Record<string, unknown>): string | undefined => identityOf(instance('x', type, config), registry);

describe('the rclone identity keeps its path as written (R891)', () => {
  it('tells remote:/a from remote:a: an absolute path and a home-relative one are different places', () => {
    expect(identity('rclone', { remote: 'sftp', path: '/a' })).not.toBe(identity('rclone', { remote: 'sftp', path: 'a' }));
    expect(identity('rclone', { remote: 'sftp', path: '/a' })).toBe('sftp:/a');
    expect(identity('rclone', { remote: 'sftp', path: 'a' })).toBe('sftp:a');
  });

  it('keeps doubled and inner slashes as written, and drops only a trailing slash', () => {
    expect(identity('rclone', { remote: 'r', path: 'a/b/' })).toBe('r:a/b');
    expect(identity('rclone', { remote: 'r', path: 'a/b' })).toBe('r:a/b');
    expect(identity('rclone', { remote: 'r', path: 'a//b' })).not.toBe(identity('rclone', { remote: 'r', path: 'a/b' }));
    expect(identity('rclone', { remote: 'r', path: '/' })).toBe('r:/');
    expect(identity('rclone', { remote: 'r', path: '//' })).toBe('r:/');
    expect(identity('rclone', { remote: 'r', path: '/' })).not.toBe(identity('rclone', { remote: 'r', path: '' }));
    expect(identity('rclone', { remote: 'r', path: '' })).toBe('r:');
  });
});

describe('a drop-in exporter’s identity is a hash of its type and its non-secret config (R892)', () => {
  const base = { path: '/vault/a', token: 'secret-token-1', options: { level: 2, password: 'pw-1' }, peers: ['key-1'] };

  it('is a hash, and the same config gives the same hash', () => {
    const was = identity('vault', base);
    expect(was).toMatch(/^[0-9a-f]{64}$/);
    expect(identity('vault', { ...base })).toBe(was);
    expect(destinationOf(instance('x', 'vault', base), registry)).toEqual({ kind: 'identified', identity: was, dropIn: true });
  });

  it('changes when a non-secret field changes, at any depth', () => {
    const was = identity('vault', base);
    expect(identity('vault', { ...base, path: '/vault/b' })).not.toBe(was);
    expect(identity('vault', { ...base, options: { ...base.options, level: 3 } })).not.toBe(was);
  });

  it('does not change when only a secret changes, at any depth: the destination is the same one', () => {
    const was = identity('vault', base);
    expect(identity('vault', { ...base, token: 'another-secret' })).toBe(was);
    expect(identity('vault', { ...base, options: { ...base.options, password: 'pw-2' } })).toBe(was);
    expect(identity('vault', { ...base, peers: ['key-2', 'key-3'] })).toBe(was);
  });

  it('is undefined for a config the type cannot read, and for a type the worker does not know', () => {
    expect(identity('vault', { path: 5 })).toBeUndefined();
    expect(identity('gone-plugin', { path: '/x' })).toBeUndefined();
  });

  it('names the type: two types with the same config are two destinations', () => {
    const twin: ExporterType = { ...vault, typeId: 'vault-two' };
    const reg = builtinRegistry();
    reg.register(vault);
    reg.register(twin);
    expect(identityOf(instance('a', 'vault', base), reg)).not.toBe(identityOf(instance('a', 'vault-two', base), reg));
  });

  it('keeps the named built-in identities as they were', () => {
    expect(identity('restic', { repository: '/r', password: 'pw' })).toBe('/r');
    expect(identity('immich', { url: 'http://immich.lan:2283/', api_key: 'k' })).toBe('http://immich.lan:2283');
    expect(destinationOf(instance('x', 'rclone', { remote: 'r', path: 'p' }), registry)).toEqual({ kind: 'identified', identity: 'r:p', dropIn: false });
  });
});
