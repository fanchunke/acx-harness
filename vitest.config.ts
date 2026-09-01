import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['packages/**/*.spec.ts', 'tests/**/*.spec.ts'],
    exclude: [
      '**/node_modules/**',
      '**/lib/**',
      'tests/**/*.e2e.spec.ts',
    ],
  },
})
