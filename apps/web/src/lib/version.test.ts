import { describe, expect, it } from 'vitest';
import { versionLabel } from './version.ts';

describe('versionLabel', () => {
  it('prefixes the version with v', () => {
    expect(versionLabel('1.17.1')).toBe('v1.17.1');
  });

  it('does not double a v the build already carries, and trims', () => {
    expect(versionLabel(' v1.17.1 ')).toBe('v1.17.1');
  });

  it('is undefined for no version, an empty one and "dev" (G-002)', () => {
    for (const none of [undefined, '', '  ', 'dev', 'DEV', 'v']) {
      expect(versionLabel(none)).toBeUndefined();
    }
  });
});
