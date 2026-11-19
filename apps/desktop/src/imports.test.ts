// The shell's one rule about Electron (design 6.1, 6.13): only main.ts and preload.ts load the `electron` package as a value.
// Its program is fetched the first time anything loads it, so a module that did would download it in a test, in the image's
// build, in a lane. Every other module takes what it needs as parameters, and may name Electron's types with `import type`.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.dirname(fileURLToPath(import.meta.url));
/** The two files that may load Electron (Task 218 writes them). */
const MAY_LOAD = new Set(['main.ts', 'preload.ts']);
const THIS_FILE = path.basename(fileURLToPath(import.meta.url));

/** A quoted name that is the package `electron` or one of its files (`'electron'`, `"electron/main"`); `electron-builder` and a relative path are not. */
const SPECIFIER = /['"]electron(?:\/[^'"]*)?['"]/g;
/** A statement that names the package only for its types: `import type …` or `export type …`. */
const TYPES_ONLY = /^(?:import|export)\s+type\b/;

/**
 * Whether `text` loads the package `electron` as a value: any quoted `electron` that is not the source of an `import type` or `export type`
 * (an import with a value, a side-effect import, `require`, `import()`, `export … from`; an inline `import { type A }` too, which a
 * `verbatimModuleSyntax` build keeps as an import of the package), or a hand-made `require` that could load it under any name.
 */
function loadsElectron(text: string): boolean {
  if (text.includes('createRequire')) return true;
  return [...text.matchAll(SPECIFIER)].some((found) => !TYPES_ONLY.test(text.slice(text.lastIndexOf(';', found.index) + 1, found.index).trim()));
}

/** The shell's source files, relative to src, tests included (a test that loaded the package would fetch Electron too). */
function sourceFiles(dir: string = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry.name) ? [path.relative(SRC, full)] : [];
  });
}

describe('which modules of the shell load Electron', () => {
  const files = sourceFiles().filter((file) => !MAY_LOAD.has(file) && file !== THIS_FILE);

  it('finds the modules of this task, so the check is not reading nothing', () => {
    expect(files).toEqual(expect.arrayContaining(['paths.ts', 'settings.ts', 'ports.ts', 'secret.ts', 'server.ts']));
  });

  it.each(files)('%s loads nothing from the electron package as a value', (file) => {
    const text = readFileSync(path.join(SRC, file), 'utf8');
    expect(loadsElectron(text), `${file} loads electron as a value`).toBe(false);
  });

  it('the pattern does catch each way of loading it (so a pass means something)', () => {
    const bad = [
      "import { app } from 'electron';",
      "import electron from 'electron'",
      "import * as e from 'electron/main'",
      "import { type App, app } from 'electron';",
      "import 'electron';",
      "export { app } from 'electron';",
      "const e = require('electron');",
      "const e = await import('electron');",
      "const require = createRequire(import.meta.url);",
    ];
    for (const line of bad) expect(loadsElectron(line), line).toBe(true);
    const fine = ["import type { App } from 'electron';", "import type { App,\n  Tray } from 'electron';", "export type { App } from 'electron';", "import { x } from './electron-thing.ts';", "import { build } from 'electron-builder';"];
    for (const line of fine) expect(loadsElectron(line), line).toBe(false);
  });

  it('runs with Electron\'s download switched off, so a mistake fails loudly and downloads nothing', () => {
    expect(process.env.ELECTRON_SKIP_BINARY_DOWNLOAD).toBe('1');
  });
});
