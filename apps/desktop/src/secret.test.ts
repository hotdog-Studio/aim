import { describe, expect, it } from 'vitest';
import { newSecret } from './secret.ts';

describe('newSecret', () => {
  it('is 32 random bytes as 64 hex digits', () => {
    expect(newSecret()).toMatch(/^[0-9a-f]{64}$/);
  });

  it('asks the random source for exactly 32 bytes and writes them as hex', () => {
    const asked: number[] = [];
    const secret = newSecret((size) => {
      asked.push(size);
      return Uint8Array.from({ length: size }, (_, i) => i * 8 + 1);
    });
    expect(asked).toEqual([32]);
    expect(secret).toBe('0109111921293139414951596169717981899199a1a9b1b9c1c9d1d9e1e9f1f9');
  });

  it('differs at every call', () => {
    expect(new Set(Array.from({ length: 20 }, () => newSecret())).size).toBe(20);
  });
});
