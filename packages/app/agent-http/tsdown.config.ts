import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts'],
  clean: true,
  dts: true,
  format: ['esm'],
  outDir: 'lib',
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  deps: {
    neverBundle: specifier => specifier.startsWith('@acx/') || specifier.startsWith('@deepseek-ai/'),
  },
})
