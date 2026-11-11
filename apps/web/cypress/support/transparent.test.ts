// isTransparent (SW-A-17): which computed colours the focus-ring check takes for no outline at all.
import { describe, expect, it } from 'vitest';
import { isTransparent } from './transparent.ts';

describe('isTransparent', () => {
  it.each(['transparent', 'rgba(0, 0, 0, 0)', 'rgba(37, 99, 235, 0)', 'oklch(0.546 0.245 262.881 / 0)', 'lab(44.2 40.1 -80.3 / 0)'])(
    'takes %s for a colour that paints nothing',
    (color) => {
      expect(isTransparent(color)).toBe(true);
    },
  );

  it.each([
    'rgb(255, 255, 0)',
    'rgba(0, 0, 0, 0.5)',
    'rgb(37, 99, 235)',
    'oklch(0.546 0.245 262.881 / 0.5)',
    'oklch(0.546 0.245 262.881)',
    'lab(44.2 40.1 -80.3 / 0.05)',
  ])('does not take %s, which paints', (color) => {
    expect(isTransparent(color)).toBe(false);
  });
});
