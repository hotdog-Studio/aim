import { defineConfig } from 'tsup';

// The shell: Electron's main process and its preload script (Task 218 writes both; design 6.1). Each is one CommonJS file: a sandboxed
// preload cannot be an ES module, and the main file is the same format so the two are built and read alike. `electron` is Electron's
// own module, supplied by the program at run time, so it is never bundled. The shell has no runtime dependency (design 6.1), so
// nothing else is installed beside it either: every other import is a Node built-in or one of the shell's own files.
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
