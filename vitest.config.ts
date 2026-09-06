import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      '@acx/dsh-agent-runtime/agent': fileURLToPath(new URL(
        './packages/agent/runtime/src/agent.ts',
        import.meta.url,
      )),
      '@acx/dsh-agent-runtime/backend-http': fileURLToPath(new URL(
        './packages/agent/runtime/src/backend-http.ts',
        import.meta.url,
      )),
      '@acx/dsh-agent-runtime/invariant': fileURLToPath(new URL(
        './packages/agent/runtime/src/invariant.ts',
        import.meta.url,
      )),
      '@acx/dsh-agent-runtime/preset-root': fileURLToPath(new URL(
        './packages/agent/runtime/src/preset-root.ts',
        import.meta.url,
      )),
      '@acx/dsh-agent-runtime': fileURLToPath(new URL(
        './packages/agent/runtime/src/index.ts',
        import.meta.url,
      )),
      '@acx/dsh-agent-http-ingress': fileURLToPath(new URL(
        './packages/transport/agent-http-ingress/src/index.ts',
        import.meta.url,
      )),
    },
  },
  test: {
    include: ['packages/**/*.spec.ts', 'tests/**/*.spec.ts'],
    exclude: [
      '**/node_modules/**',
      '**/lib/**',
      'tests/**/*.e2e.spec.ts',
    ],
  },
})
