import { readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  PROJECT_ROOT,
  readJson,
  releaseDirectory,
  runPnpm,
  sha256File,
} from './release-lib.mjs'

const rootManifest = readJson(join(PROJECT_ROOT, 'package.json'))
const directory = releaseDirectory(rootManifest.version)
const manifest = readJson(join(directory, 'manifest.json'))

if (manifest.schemaVersion !== 1 || manifest.product !== 'acx-harness') {
  throw new Error('unsupported release manifest')
}
if (manifest.version !== rootManifest.version) {
  throw new Error(`release manifest version ${String(manifest.version)} does not match the workspace`)
}
if (!Array.isArray(manifest.packages) || manifest.packages.length === 0) {
  throw new Error('release manifest contains no packages')
}

const expectedNames = new Set([
  '@acx/dsh-agent-runtime',
  '@acx/dsh-agent-http-server',
  '@acx/dsh-agent-http-app',
  '@acx/dsh-agent-web-app',
])
const verifiedArtifacts = []
for (const artifact of manifest.packages) {
  if (!expectedNames.delete(artifact.name)) {
    throw new Error(`unexpected or duplicate release package ${String(artifact.name)}`)
  }
  if (typeof artifact.file !== 'string' || basename(artifact.file) !== artifact.file) {
    throw new Error(`unsafe release artifact name ${String(artifact.file)}`)
  }
  const path = join(directory, artifact.file)
  const digest = sha256File(path)
  if (digest !== artifact.sha256) throw new Error(`checksum mismatch for ${artifact.file}`)
  if (statSync(path).size !== artifact.bytes) throw new Error(`size mismatch for ${artifact.file}`)
  verifiedArtifacts.push({ digest, file: artifact.file })
}
if (expectedNames.size > 0) {
  throw new Error(`release packages are missing: ${[...expectedNames].join(', ')}`)
}

const expectedChecksums = `${verifiedArtifacts
  .sort((left, right) => left.file.localeCompare(right.file))
  .map(artifact => `${artifact.digest}  ${artifact.file}`)
  .join('\n')}\n`
const actualChecksums = readFileSync(join(directory, 'SHA256SUMS'), 'utf8')
if (actualChecksums !== expectedChecksums) throw new Error('SHA256SUMS does not match manifest.json')

for (const [profile, files] of Object.entries(manifest.profiles ?? {})) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error(`release profile ${profile} has no package installation order`)
  }
  for (const file of files) {
    if (!manifest.packages.some(artifact => artifact.file === file)) {
      throw new Error(`release profile ${profile} references unknown artifact ${String(file)}`)
    }
  }
}

runPnpm(['exec', 'vitest', 'run', '--config', 'vitest.e2e.config.ts'], {
  env: { ACX_RELEASE_ARTIFACTS_DIR: directory },
})
