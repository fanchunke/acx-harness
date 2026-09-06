import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dump, load } from 'js-yaml'
import { PROJECT_ROOT, readJson } from './release-lib.mjs'

const RUNTIME_MANIFEST = join(PROJECT_ROOT, 'deploy/runtime-package.json')
const ROOT_LOCK = join(PROJECT_ROOT, 'pnpm-lock.yaml')
const RUNTIME_LOCK = join(PROJECT_ROOT, 'deploy/runtime-pnpm-lock.yaml')
const WORKSPACE_PATHS = [
  join(PROJECT_ROOT, 'deploy/runtime-pnpm-workspace.yaml'),
  join(PROJECT_ROOT, 'deploy/profile-pnpm-workspace.yaml'),
]

/** Synchronize both deployment workspaces with the DSH cohort recorded by the root lock. */
export function synchronizeDshOverrides() {
  const expectedVersion = readExpectedVersion()
  const expectedNames = collectDshPackageNames(readYaml(ROOT_LOCK), expectedVersion, 'root lock')
  for (const path of WORKSPACE_PATHS) {
    const workspace = readYaml(path)
    const retainedOverrides = Object.entries(workspace.overrides ?? {})
      .filter(([name]) => !isDshPackageName(name))
    workspace.overrides = Object.fromEntries([
      ...retainedOverrides,
      ...expectedNames.map(name => [name, expectedVersion]),
    ])
    writeFileSync(path, dump(workspace, {
      lineWidth: -1,
      noRefs: true,
      quotingType: "'",
    }))
  }
  return { expectedNames, expectedVersion }
}

/** Validate the committed runtime lock and both generated deployment override sets. */
export function validateDshReleaseCohort() {
  const expectedVersion = readExpectedVersion()
  const expectedNames = collectDshPackageNames(readYaml(ROOT_LOCK), expectedVersion, 'root lock')
  const expectedNameSet = new Set(expectedNames)
  const runtimeLock = readYaml(RUNTIME_LOCK)
  validateRuntimeImporter(runtimeLock, expectedVersion)
  const runtimeNames = collectDshPackageNames(runtimeLock, expectedVersion, 'runtime lock')
  for (const name of runtimeNames) {
    if (!expectedNameSet.has(name)) throw new Error(`runtime lock contains untracked DSH package ${name}`)
  }
  for (const path of WORKSPACE_PATHS) {
    validateOverrides(readYaml(path).overrides, expectedNames, expectedVersion, path)
  }
}

function validateRuntimeImporter(lock, expectedVersion) {
  const dependency = lock.importers?.['.']?.dependencies?.['@deepseek-ai/dsh']
  if (dependency?.specifier !== expectedVersion) {
    throw new Error(`runtime lock importer must specify @deepseek-ai/dsh ${expectedVersion}`)
  }
  const resolvedVersion = typeof dependency.version === 'string'
    ? dependency.version.split('(', 1)[0]
    : undefined
  if (resolvedVersion !== expectedVersion) {
    throw new Error(`runtime lock importer resolves @deepseek-ai/dsh to ${String(resolvedVersion)}`)
  }
}

/** Return whether a package belongs to the official DSH package family. */
export function isDshPackageName(name) {
  return name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')
}

function readExpectedVersion() {
  const version = readJson(RUNTIME_MANIFEST).dependencies?.['@deepseek-ai/dsh']
  if (typeof version !== 'string' || version.length === 0) {
    throw new Error('deploy/runtime-package.json must pin @deepseek-ai/dsh')
  }
  return version
}

function collectDshPackageNames(lock, expectedVersion, owner) {
  const names = new Set()
  const keys = [...Object.keys(lock.packages ?? {}), ...Object.keys(lock.snapshots ?? {})]
  for (const key of keys) {
    const separator = key.indexOf('@', 1)
    if (separator <= 0) continue
    const name = key.slice(0, separator)
    if (!isDshPackageName(name)) continue
    const version = key.slice(separator + 1).split('(', 1)[0]
    if (version !== expectedVersion) {
      throw new Error(`${owner} resolves ${name} to ${version}, expected ${expectedVersion}`)
    }
    names.add(name)
  }
  if (!names.has('@deepseek-ai/dsh')) throw new Error(`${owner} does not contain @deepseek-ai/dsh`)
  return [...names].sort()
}

function validateOverrides(overrides, expectedNames, expectedVersion, owner) {
  const actual = Object.entries(overrides ?? {}).filter(([name]) => isDshPackageName(name))
  const actualNames = actual.map(([name]) => name).sort()
  if (JSON.stringify(actualNames) !== JSON.stringify(expectedNames)) {
    throw new Error(`${owner} DSH override set does not match the root lock`)
  }
  for (const [name, version] of actual) {
    if (version !== expectedVersion) {
      throw new Error(`${owner} overrides ${name} with ${String(version)}, expected ${expectedVersion}`)
    }
  }
}

function readYaml(path) {
  const document = load(readFileSync(path, 'utf8'))
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    throw new Error(`${path} must contain a YAML mapping`)
  }
  return document
}

if (process.argv[1] !== undefined
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = synchronizeDshOverrides()
  process.stdout.write(`Pinned ${result.expectedNames.length} DSH packages to ${result.expectedVersion}\n`)
}
