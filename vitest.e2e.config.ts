import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.e2e.spec.ts'],
    exclude: ['**/node_modules/**', '**/lib/**'],
    fileParallelism: false,
    testTimeout: 30_000,
  },
})
