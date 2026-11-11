import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: [
    'src/index.ts',
    'src/agent.ts',
    'src/backend-grpc.ts',
    'src/preset-root.ts',
    'src/invariant.ts',
  ],
  clean: true,
  dts: true,
  format: ['esm'],
  outDir: 'lib',
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  deps: {
    neverBundle: specifier => specifier.startsWith('@deepseek-ai/')
      || specifier.startsWith('@bufbuild/')
      || specifier.startsWith('@grpc/'),
  },
})
