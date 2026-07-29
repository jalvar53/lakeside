import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: { '@': resolve(import.meta.dirname, 'src') },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Forks, not threads. better-sqlite3 is a native addon, and tearing down a
    // worker *thread* that still holds native database handles segfaults on
    // exit — all tests pass, then the process crashes. Child processes unwind
    // cleanly.
    pool: 'forks',
    env: {
      NOTE_ENCRYPTION_KEY: 'bGFrZXNpZGUtZGV2LWtleS0zMi1ieXRlcy1leGFjdCE=',
      WEBHOOK_SIGNING_SECRET: 'test-webhook-secret',
      NODE_ENV: 'test',
    },
  },
});
