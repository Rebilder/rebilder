import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // The first request to each workerd instance pays its cold start, which
    // can pass the 5-second default on a busy CI runner.
    testTimeout: 30_000,
  },
})
