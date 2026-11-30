import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Opt-in live AI smoke (`npm run test:ai-live -w @resolve/api`): a handful of real provider calls
 * with the keys from the environment (e.g. `set -a; . ~/.config/resolve/ai.env; set +a`). Never
 * part of `npm test`, so CI and local runs spend no free-tier quota by accident.
 */
export default defineConfig({
  root: fileURLToPath(new URL('../..', import.meta.url)),
  test: {
    environment: 'node',
    setupFiles: ['./test/helpers/load-env.ts'],
    include: ['test/live/**/*.test.ts'],
    testTimeout: 60_000,
    fileParallelism: false,
  },
});
