import { defineConfig } from 'tsup';

// The shell: Electron's main process and its preload script. Each is one CommonJS file: a sandboxed
// preload cannot be an ES module, and the main file is the same format so the two are built and read alike. `electron` is Electron's
// own module, supplied by the program at run time, so it is never bundled. The shell has no runtime dependency, so
// nothing is installed beside it: `electron-updater` and the packages it needs are development dependencies, which the bundler reads into
// `dist/main.cjs`, and the packaged app carries that one file (the packager's `files` leave `node_modules` out). Every other import is a Node
// built-in or one of the shell's own files. The packages that end up in the bundle are listed in THIRD-PARTY-NOTICES.md, and a test compares the two.
export default defineConfig({
  entry: { main: 'src/main.ts', preload: 'src/preload.ts' },
  outDir: 'dist',
  outExtension: () => ({ js: '.cjs' }),
  format: ['cjs'],
  platform: 'node',
  target: 'node24',
  clean: true,
  external: ['electron'],
});
