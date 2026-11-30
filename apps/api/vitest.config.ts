import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: ['./test/helpers/load-env.ts'],
    projects: [
      {
        extends: true,
        // 30 s: a few unit suites (ESLint guard runs, PDF parsing in a worker) take > 5 s on a
        // loaded machine, and a flaky security test gets ignored (Phase 3 review L6).
        test: { name: 'unit', include: ['test/unit/**/*.test.ts'], testTimeout: 30_000 },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts'],
          testTimeout: 60_000,
          hookTimeout: 120_000,
          // Integration suites share real databases; run files one at a time.
          fileParallelism: false,
          maxWorkers: 1,
        },
      },
    ],
  },
});
