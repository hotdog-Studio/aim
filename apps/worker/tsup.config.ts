import { cp } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'tsup';

// The production worker: one ESM file, dist/main.mjs, and beside it dist/heif-wasm-child.mjs, the process the built-in HEIC decoder
// starts with AIM's own Node (heif-decode.ts looks for it next to main.mjs). Node does not strip types inside
// node_modules, where `pnpm deploy` puts @aim/core, so core's TypeScript source is bundled in.
// Every other dependency stays external (tsup's default for package.json dependencies) and ships
// in the deployed node_modules; the natives are named here as well so they can never be inlined.
export default defineConfig({
  entry: { main: 'src/main.ts', 'heif-wasm-child': 'src/transforms/heif-wasm-child.ts' },
  outDir: 'dist',
  outExtension: () => ({ js: '.mjs' }),
  format: ['esm'],
  platform: 'node',
  target: 'node24',
  clean: true,
  noExternal: ['@aim/core'],
  external: ['better-sqlite3', 'sharp', 'exiftool-vendored', 'libheif-js'],
  // A bundled CommonJS module's `require` needs a real one in ESM output; aliased so it cannot
  // clash with the bundle's own `createRequire` import.
  banner: {
    js: "import { createRequire as __aimCreateRequire } from 'node:module';\nconst require = __aimCreateRequire(import.meta.url);",
  },
  // core's migrations resolve beside its source, which the bundle does not ship; the worker passes
  // dist/migrations to migrateDb when it finds the folder beside its entry (app.ts).
  async onSuccess() {
    await cp(fileURLToPath(new URL('../../packages/core/migrations', import.meta.url)), 'dist/migrations', {
      recursive: true,
    });
  },
});
