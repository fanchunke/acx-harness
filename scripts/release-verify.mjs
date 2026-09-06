import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import {
  PROJECT_ROOT,
  readGitValue,
  readJson,
  releaseDirectory,
  runPnpm,
  sha256File,
} from './release-lib.mjs'
import { validatePackedPackageReferences } from './release-package-policy.mjs'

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

const releasePackageNames = [
  '@acx/dsh-agent-runtime',
  '@acx/dsh-agent-http-ingress',
  '@acx/dsh-agent-http-app',
  '@acx/dsh-agent-web-app',
]
const releasePackageKinds = new Map(releasePackageNames.map(name => [
  name,
  name.endsWith('-app') ? 'bundle' : 'plugin',
]))
const expectedNames = new Set(releasePackageNames)
const releasePackagesByName = new Map(releasePackageNames.map(name => [name, true]))
const verifiedArtifacts = []
const artifactFileByName = new Map()
for (const artifact of manifest.packages) {
  if (!expectedNames.delete(artifact.name)) {
    throw new Error(`unexpected or duplicate release package ${String(artifact.name)}`)
  }
  if (typeof artifact.file !== 'string' || basename(artifact.file) !== artifact.file) {
    throw new Error(`unsafe release artifact name ${String(artifact.file)}`)
  }
  const path = join(directory, artifact.file)
  if (artifact.version !== rootManifest.version) {
    throw new Error(`release package ${artifact.name} has version ${String(artifact.version)}`)
  }
  if (artifact.kind !== releasePackageKinds.get(artifact.name)) {
    throw new Error(`release package ${artifact.name} has invalid kind ${String(artifact.kind)}`)
  }
  const digest = sha256File(path)
  if (digest !== artifact.sha256) throw new Error(`checksum mismatch for ${artifact.file}`)
  if (statSync(path).size !== artifact.bytes) throw new Error(`size mismatch for ${artifact.file}`)
  const packedManifest = JSON.parse(execFileSync(
    'tar', ['-xOf', path, 'package/package.json'], { encoding: 'utf8' },
  ))
  if (packedManifest.name !== artifact.name || packedManifest.version !== rootManifest.version) {
    throw new Error(`archive identity mismatch for ${artifact.file}`)
  }
  validatePackedPackageReferences(
    packedManifest,
    releasePackagesByName,
    rootManifest.version,
  )
  verifiedArtifacts.push({ digest, file: artifact.file })
  artifactFileByName.set(artifact.name, artifact.file)
}
if (expectedNames.size > 0) {
  throw new Error(`release packages are missing: ${[...expectedNames].join(', ')}`)
}

if (process.env.ACX_RELEASE_REQUIRE_CLEAN === '1') {
  const expectedTag = `v${rootManifest.version}`
  if (manifest.source?.tag !== expectedTag) {
    throw new Error(`clean release manifest must record tag ${expectedTag}`)
  }
  if (manifest.source?.dirty !== false) {
    throw new Error('clean release manifest must record dirty=false')
  }
  const head = readGitValue(['rev-parse', '--verify', 'HEAD'])
  const status = readGitValue(['status', '--porcelain'])
  if (head === undefined || status === undefined) {
    throw new Error('cannot verify clean release Git provenance')
  }
  if (manifest.source?.commit !== head) {
    throw new Error('clean release manifest commit does not match HEAD')
  }
  if (status.length > 0) throw new Error('release verification source tree is dirty')
}

const expectedChecksums = `${verifiedArtifacts
  .sort((left, right) => left.file.localeCompare(right.file))
  .map(artifact => `${artifact.digest}  ${artifact.file}`)
  .join('\n')}\n`
const actualChecksums = readFileSync(join(directory, 'SHA256SUMS'), 'utf8')
if (actualChecksums !== expectedChecksums) throw new Error('SHA256SUMS does not match manifest.json')

const expectedProfiles = {
  'acx-agent-http': [
    '@acx/dsh-agent-runtime',
    '@acx/dsh-agent-http-ingress',
    '@acx/dsh-agent-http-app',
  ],
  web: [
    '@acx/dsh-agent-runtime',
    '@acx/dsh-agent-web-app',
  ],
}
if (manifest.profiles === null || typeof manifest.profiles !== 'object' || Array.isArray(manifest.profiles)) {
  throw new Error('release manifest profiles must be an object')
}
const actualProfileNames = Object.keys(manifest.profiles).sort()
const expectedProfileNames = Object.keys(expectedProfiles).sort()
if (JSON.stringify(actualProfileNames) !== JSON.stringify(expectedProfileNames)) {
  throw new Error('release manifest has an unexpected profile set')
}
for (const [profile, packageNames] of Object.entries(expectedProfiles)) {
  const expectedFiles = packageNames.map((name) => {
    const file = artifactFileByName.get(name)
    if (file === undefined) throw new Error(`release profile ${profile} references missing package ${name}`)
    return file
  })
  const actualFiles = manifest.profiles[profile]
  if (!Array.isArray(actualFiles)
    || JSON.stringify(actualFiles) !== JSON.stringify(expectedFiles)) {
    throw new Error(`release profile ${profile} has an invalid package installation order`)
  }
}

const verificationState = mkdtempSync(join(tmpdir(), 'acx-release-verify-'))
try {
  runPnpm(['exec', 'vitest', 'run', '--config', 'vitest.e2e.config.ts'], {
    env: {
      ACX_RELEASE_ARTIFACTS_DIR: directory,
      npm_config_offline: 'false',
      npm_config_prefer_offline: 'false',
      npm_config_store_dir: join(verificationState, 'pnpm-store'),
      XDG_CACHE_HOME: join(verificationState, 'cache'),
    },
  })
} finally {
  rmSync(verificationState, { recursive: true, force: true })
}
