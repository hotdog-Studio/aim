import { defineConfig } from 'vitest/config';

const project = (dir: string, globalSetup: string[] = []) => ({
  extends: true as const,
  test: { name: dir.split('/')[1], root: dir, globalSetup },
});

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    passWithNoTests: true,
    projects: [project('packages/core'), project('apps/worker', ['../../test/global-setup.ts']), project('apps/web')],
    reporters: process.env.CI
      ? ['default', ['junit', { outputFile: 'results/vitest/test-results.xml' }]]
      : ['default'],
    coverage: { provider: 'v8', reporter: ['text', 'lcov'], reportsDirectory: 'coverage' },
  },
});
