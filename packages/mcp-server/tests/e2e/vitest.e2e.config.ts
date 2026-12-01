import path from 'node:path'
import { defineConfig } from 'vitest/config'

const pkgRoot = path.resolve(__dirname, '../..')

export default defineConfig({
  root: pkgRoot,
  test: {
    environment: 'node',
    include: ['tests/e2e/**/*.e2e.ts'],
    exclude: ['node_modules', 'dist'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
