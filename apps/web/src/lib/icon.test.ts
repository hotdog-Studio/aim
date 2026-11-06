import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Next serves `app/icon.svg` as the site icon by file convention (no code references it), so a
// missing or malformed file would only show up as a blank tab icon.
const ICON = join(import.meta.dirname, '..', 'app', 'icon.svg');

describe('the site icon', () => {
  it('is the Material Symbols image_arrow_up glyph with a fill for each colour scheme', () => {
    const svg = readFileSync(ICON, 'utf8');
    expect(svg.startsWith('<svg ')).toBe(true);
    expect(svg).toContain('viewBox="0 -960 960 960"');
    expect(svg).toContain('<path d="M480-480ZM200-120q-33 0-56.5-23.5T120-200v-560q0-33 23.5-56.5T200-840h320v80H200v560h560v-280h80v280q0 33-23.5 56.5T760-120H200Zm40-160h480L570-480 450-320l-90-120-120 160Zm480-280v-167l-64 63-56-56 160-160 160 160-56 56-64-63v167h-80Z"/>');
    expect(svg).toContain('@media (prefers-color-scheme:dark)');
    expect(svg).toContain('Apache License 2.0');
  });
});

// The unread icon is the site icon with a red dot (R327): `TabIcon` swaps the icon link's href to it
// while anything is unread. It is a static file, so it is served from `public/`.
const UNREAD_ICON = join(import.meta.dirname, '..', '..', 'public', 'icon-unread.svg');

const glyphOf = (svg: string): string | undefined => /<path d="([^"]+)"/.exec(svg)?.[1];

describe('the unread icon', () => {
  const site = readFileSync(ICON, 'utf8');
  const unread = readFileSync(UNREAD_ICON, 'utf8');

  it('draws the site icon’s glyph, in the same blue for each colour scheme', () => {
    expect(unread.startsWith('<svg ')).toBe(true);
    expect(unread).toContain('viewBox="0 -960 960 960"');
    expect(glyphOf(unread)).toBeDefined();
    expect(glyphOf(unread)).toBe(glyphOf(site));
    expect(unread).toContain('path{fill:#1d4ed8}');
    expect(unread).toContain('@media (prefers-color-scheme:dark){path{fill:#60a5fa}');
    expect(unread).toContain('Apache License 2.0');
  });

  it('adds a red-600 dot in the top right corner, ringed in the page background in each scheme', () => {
    const circle = (cls: string): { cx: number; cy: number; r: number } => {
      const tag = new RegExp(`<circle class="${cls}"[^>]*>`).exec(unread)?.[0] ?? '';
      const num = (name: string): number => Number(new RegExp(`${name}="(-?\\d+)"`).exec(tag)?.[1]);
      return { cx: num('cx'), cy: num('cy'), r: num('r') };
    };
    const dot = circle('dot');
    const ring = circle('ring');
    // In the top right quarter of the 960-unit box (y runs from -960 to 0), and the ring wider than the dot.
    expect(dot.cx).toBeGreaterThan(480);
    expect(dot.cy).toBeLessThan(-480);
    expect(ring).toMatchObject({ cx: dot.cx, cy: dot.cy });
    expect(ring.r).toBeGreaterThan(dot.r);
    // The dot must read at 16 px: at least 5 px across.
    expect((dot.r * 2 * 16) / 960).toBeGreaterThanOrEqual(5);
    expect(unread).toContain('.dot{fill:#dc2626}');
    expect(unread).toContain('.ring{fill:#fff}');
    expect(unread).toMatch(/@media \(prefers-color-scheme:dark\)\{.*\.ring\{fill:#09090b\}/);
    // The ring is drawn first, so the dot sits on it.
    expect(unread.indexOf('class="ring"')).toBeLessThan(unread.indexOf('class="dot"'));
  });
});
