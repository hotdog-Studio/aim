import { z } from 'zod';
import { isMasked, maskConfig, maskSecret, mergeMaskedConfig, secretPaths } from './secrets.ts';

const schema = z.toJSONSchema(z.object({ url: z.string(), api_key: z.string().meta({ secret: true }) }));

test('maskSecret keeps the last four characters', () => {
  expect(maskSecret('abcdef1a2b')).toBe('••••1a2b');
  expect(maskSecret('abc')).toBe('••••');
  expect(isMasked('••••1a2b')).toBe(true);
  expect(isMasked('plain')).toBe(false);
});
test('secretPaths finds nested secrets', () => {
  const nested = z.toJSONSchema(z.object({ auth: z.object({ token: z.string().meta({ secret: true }) }), url: z.string() }));
  expect(secretPaths(nested)).toEqual(['auth.token']);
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
