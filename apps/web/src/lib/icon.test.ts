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
