import { z } from 'zod';
import { UNKNOWN_CONFIG_SCHEMA, copyLeftOut, copySecrets, fileOnlyPaths, isMasked, leftOutPaths, maskConfig, maskSecret, mergeMaskedConfig, secretPaths, stripLeftOut, stripSecrets } from './secrets.ts';

const schema = z.toJSONSchema(z.object({ url: z.string(), api_key: z.string().meta({ secret: true }) }));

test('maskSecret keeps the last four characters', () => {
  expect(maskSecret('abcdef1a2b')).toBe('••••1a2b');
  expect(maskSecret('abc')).toBe('••••');
  expect(isMasked('••••1a2b')).toBe(true);
  expect(isMasked('plain')).toBe(false);
});
test('isMasked matches only the exact mask shape: the prefix plus at most four characters', () => {
  expect(isMasked('••••')).toBe(true);
  expect(isMasked('••••a\nb\n')).toBe(true);
  expect(isMasked('••••abcde')).toBe(false);
  expect(isMasked('••••hunter2-is-my-real-password')).toBe(false);
  expect(isMasked(' ••••1a2b')).toBe(false);
});
test('a plaintext secret that starts with the mask prefix is written, not swapped for the stored one', () => {
  const merged = mergeMaskedConfig({ url: 'u', api_key: '••••my-real-new-secret' }, { url: 'u', api_key: 'old' }, schema);
  expect(merged).toEqual({ url: 'u', api_key: '••••my-real-new-secret' });
});
test('secretPaths finds nested secrets', () => {
  const nested = z.toJSONSchema(z.object({ auth: z.object({ token: z.string().meta({ secret: true }) }), url: z.string() }));
  expect(secretPaths(nested)).toEqual([['auth', 'token']]);
});
test('maskConfig masks only secret paths', () => {
  expect(maskConfig({ url: 'u', api_key: 'abcdef1a2b' }, schema)).toEqual({ url: 'u', api_key: '••••1a2b' });
});
test('mergeMaskedConfig keeps the stored secret when the masked value comes back', () => {
  expect(mergeMaskedConfig({ url: 'v', api_key: '••••1a2b' }, { url: 'u', api_key: 'abcdef1a2b' }, schema)).toEqual({ url: 'v', api_key: 'abcdef1a2b' });
});
test('mergeMaskedConfig accepts a new plaintext secret', () => {
  expect(mergeMaskedConfig({ api_key: 'new' }, { api_key: 'old' }, schema).api_key).toBe('new');
});
test('mergeMaskedConfig drops a masked secret with no stored value', () => {
  expect('api_key' in mergeMaskedConfig({ api_key: '••••1a2b' }, undefined, schema)).toBe(false);
});

describe('object-valued, nullable and empty secrets', () => {
  // The webhook notifier: every header value is a secret.
  const webhook = z.toJSONSchema(
    z.object({ url: z.string(), headers: z.record(z.string(), z.string()).meta({ secret: true }).default({}) }),
  );

  it('secretPaths reports a secret record as one path', () => {
    expect(secretPaths(webhook)).toEqual([['headers']]);
  });
  it('maskConfig masks every header value of a secret record', () => {
    const config = { url: 'https://hook.example', headers: { Authorization: 'Bearer abcdef1234', 'X-Token': 'zz99yy88' } };
    expect(maskConfig(config, webhook)).toEqual({
      url: 'https://hook.example',
      headers: { Authorization: '••••1234', 'X-Token': '••••yy88' },
    });
    expect(config.headers.Authorization).toBe('Bearer abcdef1234');
  });
  it('mergeMaskedConfig restores masked headers one by one and keeps new plaintext ones', () => {
    const existing = { url: 'u', headers: { Authorization: 'Bearer abcdef1234', 'X-Old': 'gone-value' } };
    const incoming = { url: 'u', headers: { Authorization: '••••1234', 'X-New': 'plain-new', 'X-Stale': '••••9999' } };
    expect(mergeMaskedConfig(incoming, existing, webhook)).toEqual({
      url: 'u',
      headers: { Authorization: 'Bearer abcdef1234', 'X-New': 'plain-new' },
    });
  });

  const nullable = z.toJSONSchema(z.object({ api_key: z.string().meta({ secret: true }).nullable() }));

  it('a nullable secret string (anyOf branch) is masked and null passes through', () => {
    expect(secretPaths(nullable)).toEqual([['api_key']]);
    expect(maskConfig({ api_key: 'abcdef1a2b' }, nullable)).toEqual({ api_key: '••••1a2b' });
    expect(maskConfig({ api_key: null }, nullable)).toEqual({ api_key: null });
    expect(mergeMaskedConfig({ api_key: '••••1a2b' }, { api_key: 'abcdef1a2b' }, nullable)).toEqual({ api_key: 'abcdef1a2b' });
  });

  it('an empty-string secret is left as-is', () => {
    expect(maskConfig({ url: 'u', api_key: '' }, schema)).toEqual({ url: 'u', api_key: '' });
    expect(mergeMaskedConfig({ api_key: '' }, { api_key: 'old-secret' }, schema)).toEqual({ api_key: '' });
  });

  const nestedObject = z.toJSONSchema(
    z.object({ auth: z.object({ user: z.string(), password: z.string(), port: z.number() }).meta({ secret: true }) }),
  );

  it('a nested object secret masks every string leaf and restores them one by one', () => {
    const stored = { auth: { user: 'alice-admin', password: 'hunter2222', port: 22 } };
    expect(maskConfig(stored, nestedObject)).toEqual({ auth: { user: '••••dmin', password: '••••2222', port: 22 } });
    const incoming = { auth: { user: '••••dmin', password: 'changed-pw', port: 2222 } };
    expect(mergeMaskedConfig(incoming, stored, nestedObject)).toEqual({ auth: { user: 'alice-admin', password: 'changed-pw', port: 2222 } });
  });

  it('secrets inside array items are masked per item and restored by index', () => {
    const servers = z.toJSONSchema(z.object({ servers: z.array(z.object({ url: z.string(), token: z.string().meta({ secret: true }) })) }));
    expect(secretPaths(servers)).toEqual([['servers', '*', 'token']]);
    const stored = { servers: [{ url: 'a', token: 'token-aaaa' }, { url: 'b', token: 'token-bbbb' }] };
    const masked = maskConfig(stored, servers);
    expect(masked).toEqual({ servers: [{ url: 'a', token: '••••aaaa' }, { url: 'b', token: '••••bbbb' }] });
    expect(mergeMaskedConfig(masked, stored, servers)).toEqual(stored);
  });

  it('non-string leaves under a secret pass through untouched', () => {
    const loose = z.toJSONSchema(z.object({ extra: z.record(z.string(), z.unknown()).meta({ secret: true }) }));
    expect(maskConfig({ extra: { n: 5, b: true, s: 'secret-value', list: ['abcdefgh'] } }, loose)).toEqual({
      extra: { n: 5, b: true, s: '••••alue', list: ['••••efgh'] },
    });
  });

  it('a secret list restores masked entries by index and drops masked entries with nothing stored', () => {
    const keys = z.toJSONSchema(z.object({ keys: z.array(z.string()).meta({ secret: true }) }));
    const stored = { keys: ['key-one-1111', 'key-two-2222'] };
    expect(mergeMaskedConfig({ keys: ['••••1111', 'brand-new', '••••3333'] }, stored, keys)).toEqual({
      keys: ['key-one-1111', 'brand-new'],
    });
  });
});

test('UNKNOWN_CONFIG_SCHEMA masks every string at any depth and restores each by position', () => {
  const stored = { url: 'http://h.lan', port: 80, auth: { password: 'pw-5678' }, headers: ['Bearer abc-4321'] };
  const masked = maskConfig(stored, UNKNOWN_CONFIG_SCHEMA);
  expect(masked).toEqual({ url: '••••.lan', port: 80, auth: { password: '••••5678' }, headers: ['••••4321'] });
  expect(mergeMaskedConfig({ ...masked, port: 81 }, stored, UNKNOWN_CONFIG_SCHEMA)).toEqual({ ...stored, port: 81 });
  expect(mergeMaskedConfig(masked, undefined, UNKNOWN_CONFIG_SCHEMA)).toEqual({ port: 80, auth: {}, headers: [] });
  expect(Object.isFrozen(UNKNOWN_CONFIG_SCHEMA)).toBe(true);
});

describe('stripSecrets: a config without its secret fields', () => {
  const schema = z.toJSONSchema(
    z.object({
      path: z.string(),
      token: z.string().meta({ secret: true }),
      nested: z.object({ level: z.number(), password: z.string().meta({ secret: true }) }),
      peers: z.array(z.string().meta({ secret: true })),
    }),
    { io: 'input' },
  ) as Record<string, unknown>;

  it('drops every secret field at any depth and keeps the rest', () => {
    const config = { path: '/a', token: 't', nested: { level: 2, password: 'p' }, peers: ['k1', 'k2'] };
    expect(stripSecrets(config, schema)).toEqual({ path: '/a', nested: { level: 2 }, peers: [] });
    expect(config.token).toBe('t');
  });

  it('keeps nothing when no schema says what is secret: the whole config is', () => {
    expect(stripSecrets({ path: '/a' }, UNKNOWN_CONFIG_SCHEMA)).toEqual({});
  });
});

describe('copySecrets: the secret fields of one config set in another', () => {
  const schema = z.toJSONSchema(
    z.object({
      path: z.string(),
      token: z.string().meta({ secret: true }),
      nested: z.object({ level: z.number(), password: z.string().meta({ secret: true }) }),
      peers: z.array(z.object({ name: z.string(), key: z.string().meta({ secret: true }) })),
    }),
    { io: 'input' },
  ) as Record<string, unknown>;

  const listSchema = z.toJSONSchema(z.object({ path: z.string().optional(), peers: z.array(z.string().meta({ secret: true })) }), { io: 'input' }) as Record<string, unknown>;
  const recordSchema = z.toJSONSchema(z.object({ headers: z.record(z.string(), z.string().meta({ secret: true })) }), { io: 'input' }) as Record<string, unknown>;

  it('copies a secret at any depth to the same path and keeps the rest of the target', () => {
    const from = { path: '/here', token: 't', nested: { level: 1, password: 'p' }, peers: [{ name: 'a', key: 'k1' }, { name: 'b', key: 'k2' }] };
    const to = { path: '/file', nested: { level: 2 }, peers: [{ name: 'a' }, { name: 'b' }] };
    expect(copySecrets(from, to, schema)).toEqual({
      path: '/file',
      token: 't',
      nested: { level: 2, password: 'p' },
      peers: [{ name: 'a', key: 'k1' }, { name: 'b', key: 'k2' }],
    });
  });

  it('never copies a field that is not secret', () => {
    expect(copySecrets({ path: '/here', extra: 1 }, { path: '/file' }, schema)).toEqual({ path: '/file' });
  });

  it('changes neither config it is given', () => {
    const from = { token: 't', nested: { password: 'p' } };
    const to = { nested: { level: 2 } };
    copySecrets(from, to, schema);
    expect(from).toEqual({ token: 't', nested: { password: 'p' } });
    expect(to).toEqual({ nested: { level: 2 } });
  });

  it('keeps what the target has where the source has no value', () => {
    expect(copySecrets({ path: '/here' }, { path: '/file', token: 'own', nested: { level: 2, password: 'own-p' } }, schema)).toEqual({
      path: '/file',
      token: 'own',
      nested: { level: 2, password: 'own-p' },
    });
  });

  it('does not make a branch for a secret that is not there to set into', () => {
    expect(copySecrets({ nested: { password: 'p' } }, { path: '/file' }, schema)).toEqual({ path: '/file' });
  });

  it('keeps this machine\'s list of secret strings where the target\'s list is empty', () => {
    expect(copySecrets({ peers: ['k1', 'k2'] }, { path: '/file', peers: [] }, listSchema)).toEqual({ path: '/file', peers: ['k1', 'k2'] });
  });

  it('keeps this machine\'s record of secret values where the target\'s record is empty', () => {
    expect(copySecrets({ headers: { a: 'v1', b: 'v2' } }, { headers: {} }, recordSchema)).toEqual({ headers: { a: 'v1', b: 'v2' } });
  });

  it('keeps the target\'s own container when the source holds another kind', () => {
    expect(copySecrets({ peers: { a: 'v' } }, { peers: [] }, listSchema)).toEqual({ peers: [] });
    expect(copySecrets({ headers: ['v'] }, { headers: {} }, recordSchema)).toEqual({ headers: {} });
  });

  it('copies every string of a type nobody describes', () => {
    const from = { url: 'u', auth: { token: 'tok' }, headers: ['h1', 'h2'] };
    expect(copySecrets(from, {}, UNKNOWN_CONFIG_SCHEMA)).toEqual(from);
  });
});

describe('the settings file leaves out the fields marked omit_from_file as well as the secret ones', () => {
  const marked = z.toJSONSchema(
    z.object({
      url: z.string().meta({ omit_from_file: true }),
      server: z.string(),
      token: z.string().meta({ secret: true }),
      nested: z.object({ topic: z.string().meta({ omit_from_file: true }), level: z.number() }),
    }),
    { io: 'input' },
  ) as Record<string, unknown>;

  it('finds the marked fields beside the secret ones, and secretPaths still finds only the secret ones', () => {
    expect(leftOutPaths(marked)).toEqual([['url'], ['token'], ['nested', 'topic']]);
    expect(secretPaths(marked)).toEqual([['token']]);
    expect(fileOnlyPaths(marked)).toEqual([['url'], ['nested', 'topic']]);
  });

  it('strips them, and stripSecrets keeps them: only the settings file reads the mark', () => {
    const config = { url: 'https://hook.lan/h/TOKEN?token=TOKEN', server: 'https://ntfy.sh', token: 't', nested: { topic: 'my-topic', level: 2 } };
    expect(stripLeftOut(config, marked)).toEqual({ server: 'https://ntfy.sh', nested: { level: 2 } });
    expect(stripSecrets(config, marked)).toEqual({ url: config.url, server: config.server, nested: config.nested });
    expect(maskConfig(config, marked)).toEqual({ ...config, token: '••••' });
  });

  it('copies them from the other config, as a secret is copied', () => {
    const from = { url: 'https://here.lan/h/KEY', server: 'https://here', token: 'own', nested: { topic: 'here-topic', level: 1 } };
    const to = { server: 'https://file', nested: { level: 2 } };
    expect(copyLeftOut(from, to, marked)).toEqual({ url: from.url, server: 'https://file', token: 'own', nested: { topic: 'here-topic', level: 2 } });
    expect(copySecrets(from, to, marked)).toEqual({ server: 'https://file', token: 'own', nested: { level: 2 } });
  });

  it('counts a mark on one branch of a union', () => {
    const union = z.toJSONSchema(z.object({ topic: z.union([z.string().meta({ omit_from_file: true }), z.null()]) }), { io: 'input' }) as Record<string, unknown>;
    expect(leftOutPaths(union)).toEqual([['topic']]);
  });

  it('leaves out the whole config of a type nobody describes', () => {
    expect(leftOutPaths(UNKNOWN_CONFIG_SCHEMA)).toEqual([[]]);
    expect(stripLeftOut({ url: 'u' }, UNKNOWN_CONFIG_SCHEMA)).toEqual({});
  });
});
