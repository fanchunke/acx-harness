import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import {
  PROJECT_ROOT,
  readGitValue,
  readJson,
  readWorkspacePackages,
  releaseDirectory,
  requireReleaseVersion,
  runPnpm,
  sha256File,
} from './release-lib.mjs'
import {
  validatePackedPackageReferences,
  validateReleasePackageReferences,
} from './release-package-policy.mjs'
import { validateDshReleaseCohort } from './release-sync-dsh-overrides.mjs'

const rootManifest = readJson(join(PROJECT_ROOT, 'package.json'))
const version = requireReleaseVersion(rootManifest.version, 'root package')
const tag = process.env.ACX_RELEASE_TAG
if (tag !== undefined && tag !== `v${version}`) {
  throw new Error(`ACX_RELEASE_TAG must be v${version}, received ${tag}`)
}

const packages = readWorkspacePackages()
const packagesByName = new Map(packages.map(entry => [entry.manifest.name, entry]))
validateDshReleaseCohort()
validatePackages(packages, packagesByName, version)

const gitStatus = readGitValue(['status', '--porcelain'])
const dirty = gitStatus === undefined || gitStatus.length > 0
if (process.env.ACX_RELEASE_REQUIRE_CLEAN === '1') {
  if (gitStatus === undefined) throw new Error('cannot verify release source tree status')
  if (dirty) throw new Error('release source tree is dirty')
}

const outputDirectory = releaseDirectory(version)
const artifactRoot = join(PROJECT_ROOT, 'artifacts')
if (relative(artifactRoot, outputDirectory).startsWith('..')) {
  throw new Error('refusing to clean an artifact directory outside the project artifact root')
}
rmSync(outputDirectory, { recursive: true, force: true })
mkdirSync(outputDirectory, { recursive: true })

const artifacts = []
for (const { directory, manifest } of packages) {
  const file = `${manifest.name.replace(/^@/u, '').replaceAll('/', '-')}-${version}.tgz`
  const path = join(outputDirectory, file)
  runPnpm(['--filter', manifest.name, 'pack', '--out', path])
  if (!existsSync(path)) throw new Error(`pnpm did not create ${path}`)
  const packedManifest = JSON.parse(execFileSync(
    'tar', ['-xOf', path, 'package/package.json'], { encoding: 'utf8' },
  ))
  if (packedManifest.name !== manifest.name) {
    throw new Error(`${manifest.name} packed as ${String(packedManifest.name)}`)
  }
  validatePackedPackageReferences(packedManifest, packagesByName, version)
  if (typeof manifest.main === 'string' && !existsSync(join(directory, manifest.main))) {
    throw new Error(`${manifest.name} prepack did not create ${manifest.main}`)
  }
  artifacts.push({
    name: manifest.name,
    version,
    kind: releaseKind(manifest),
    file,
    bytes: statSync(path).size,
    sha256: sha256File(path),
  })
}

const artifactByName = new Map(artifacts.map(artifact => [artifact.name, artifact]))
const manifest = {
  schemaVersion: 1,
  product: 'acx-harness',
  version,
  source: {
    tag: tag ?? null,
    commit: readGitValue(['rev-parse', '--verify', 'HEAD']) ?? null,
    dirty,
  },
  packages: artifacts,
  profiles: {
    'acx-agent-http': filesFor([
      '@acx/dsh-agent-runtime',
      '@acx/dsh-agent-http-ingress',
      '@acx/dsh-agent-http-app',
    ]),
    web: filesFor([
      '@acx/dsh-agent-runtime',
      '@acx/dsh-agent-web-app',
    ]),
  },
}

writeFileSync(
  join(outputDirectory, 'manifest.json'),
  `${JSON.stringify(manifest, null, 2)}\n`,
)
writeFileSync(
  join(outputDirectory, 'SHA256SUMS'),
  `${[...artifacts]
    .sort((left, right) => left.file.localeCompare(right.file))
    .map(artifact => `${artifact.sha256}  ${artifact.file}`)
    .join('\n')}\n`,
)

process.stdout.write(`${outputDirectory}\n`)

function filesFor(names) {
  return names.map((name) => {
    const artifact = artifactByName.get(name)
    if (artifact === undefined) throw new Error(`release profile references missing package ${name}`)
    return artifact.file
  })
}

function releaseKind(manifest) {
  if (manifest.dsh?.bundle?.patch !== undefined) return 'bundle'
  if (manifest.peerDependencies?.['@deepseek-ai/cordis'] !== undefined) return 'plugin'
  return 'library'
}

function validatePackages(entries, byName, releaseVersion) {
  if (entries.length === 0) throw new Error('no publishable workspace packages found')
  validateReleasePackageReferences(entries, byName, releaseVersion)
  for (const { directory, manifest } of entries) {
    if (typeof manifest.name !== 'string' || !manifest.name.startsWith('@acx/dsh-')) {
      throw new Error(`${relative(PROJECT_ROOT, directory)} must use an @acx/dsh-* package name`)
    }
    if (manifest.dsh?.profile !== undefined) {
      throw new Error(`${manifest.name} is a package and must not declare dsh.profile`)
    }
    const patch = manifest.dsh?.bundle?.patch
    if (patch !== undefined) {
      if (typeof patch !== 'string' || !patch.startsWith('./')) {
        throw new Error(`${manifest.name} must declare a relative dsh.bundle.patch`)
      }
      if (!existsSync(join(directory, patch))) {
        throw new Error(`${manifest.name} bundle patch does not exist: ${patch}`)
      }
      const files = Array.isArray(manifest.files) ? manifest.files : []
      if (!files.includes(patch.slice(2))) {
        throw new Error(`${manifest.name} files must include ${patch.slice(2)}`)
      }
    }
  }
}
