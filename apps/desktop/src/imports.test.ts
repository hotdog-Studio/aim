// The shell's one rule about Electron: only main.ts and preload.ts load the `electron` package as a value.
// Its program is fetched the first time anything loads it, so a module that did would download it in a test, in the image's
// build, in a lane. Every other module takes what it needs as parameters, and may name Electron's types with `import type`.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.dirname(fileURLToPath(import.meta.url));
/** The two files that may load Electron, and the updater, which loads it. */
const MAY_LOAD = new Set(['main.ts', 'preload.ts']);
const THIS_FILE = path.basename(fileURLToPath(import.meta.url));

/** A quoted name (single, double or backtick quotes) that is the package `electron` or `electron-updater`, or one of their files; `electron-builder` and a relative path are not. */
const SPECIFIER = /['"`]electron(?:-updater)?(?:\/[^'"`]*)?['"`]/g;
/** The words that begin a statement that can name a module. */
const KEYWORD = /\b(?:import|export)\b/g;
/** A statement that names the package only for its types: `import type …` or `export type …` (not `import type, { app }` or `import type from`: there `type` names a value). */
const TYPES_ONLY = /^(?:import|export)\s+type\b(?!\s*,)(?!\s+from\b)/;

/**
 * Whether `text` loads the package `electron` as a value. Each quoted `electron` is judged by the text from the last `import` or `export`
 * before it (so a file written without semicolons is read right): it is type-only only when that text is `import type …` or
 * `export type …` and ends in `from`, with the quoted name straight after. Anything else is a load: an import with a value, a
 * side-effect import, `require`, `import()` in any quotes, `export … from`, and an inline `import { type A }`, which a
 * `verbatimModuleSyntax` build keeps as an import of the package. So is a hand-made `require` that could load it under any name.
 */
function loadsElectron(text: string): boolean {
  if (text.includes('createRequire')) return true;
  return [...text.matchAll(SPECIFIER)].some((found) => {
    const before = text.slice(0, found.index);
    const statementAt = [...before.matchAll(KEYWORD)].at(-1)?.index ?? 0;
    const statement = before.slice(statementAt).trim();
    return !(TYPES_ONLY.test(statement) && statement.endsWith('from'));
  });
}

/** The shell's source files, relative to src, tests included (a test that loaded the package would fetch Electron too). */
function sourceFiles(dir: string = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry.name) ? [path.relative(SRC, full)] : [];
  });
}

describe('which modules of the shell load Electron or the updater', () => {
  const files = sourceFiles().filter((file) => !MAY_LOAD.has(file) && file !== THIS_FILE);

  it('finds the modules of this task, so the check is not reading nothing', () => {
    expect(files).toEqual(expect.arrayContaining(['paths.ts', 'settings.ts', 'ports.ts', 'secret.ts', 'server.ts']));
  });

  it.each(files)('%s loads nothing from the electron or electron-updater package as a value', (file) => {
    const text = readFileSync(path.join(SRC, file), 'utf8');
    expect(loadsElectron(text), `${file} loads electron or electron-updater as a value`).toBe(false);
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
      "import type { A } from './a'\nimport { app } from 'electron'",
      "import type { A } from './a'\nconst e = require('electron')",
      "import type { A } from './a';\nconst e = require('electron')",
      'const e = await import(`electron`);',
      "export * from 'electron'",
      "import type, { app } from 'electron'",
      "import type from 'electron'",
      // The updater is held to the same rule: its first load pulls in Electron's own `app`.
      "import { NsisUpdater } from 'electron-updater';",
      "import updater from 'electron-updater'",
      "import * as u from 'electron-updater/out/main'",
      "const { AppImageUpdater } = require('electron-updater');",
      "const u = await import('electron-updater');",
      "export { autoUpdater } from 'electron-updater';",
      "import { type UpdateInfo, NsisUpdater } from 'electron-updater';",
    ];
    for (const line of bad) expect(loadsElectron(line), line).toBe(true);
    const fine = ["import type { UpdateInfo } from 'electron-updater';", "export type { AppUpdater } from 'electron-updater';", "import { x } from './electron-updater-thing.ts';", "import type { App } from 'electron';", "import type { App,\n  Tray } from 'electron';", "export type { App } from 'electron';", "import { x } from './electron-thing.ts';", "import { build } from 'electron-builder';", "import type { A } from './a'\nimport type { App } from 'electron'\nconst x = 1"];
    for (const line of fine) expect(loadsElectron(line), line).toBe(false);
  });

  it('preload.ts, which runs inside the page\'s sandbox, never names the updater: only main.ts makes it', () => {
    expect(readFileSync(path.join(SRC, 'preload.ts'), 'utf8')).not.toContain('electron-updater');
  });

  it('runs with Electron\'s download switched off, so a mistake fails loudly and downloads nothing', () => {
    expect(process.env.ELECTRON_SKIP_BINARY_DOWNLOAD).toBe('1');
  });
});
