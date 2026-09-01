import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** Read one JSON document from disk. */
export function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

/** Return every publishable package in the two-level workspace layout. */
export function readWorkspacePackages() {
  const packagesRoot = join(PROJECT_ROOT, 'packages')
  const packages = []
  for (const group of readdirSync(packagesRoot, { withFileTypes: true })) {
    if (!group.isDirectory()) continue
    const groupPath = join(packagesRoot, group.name)
    for (const entry of readdirSync(groupPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const directory = join(groupPath, entry.name)
      const manifest = readJson(join(directory, 'package.json'))
      if (manifest.private === true) continue
      packages.push({ directory, manifest })
    }
  }
  return packages.sort((left, right) => left.manifest.name.localeCompare(right.manifest.name))
}

/** Resolve the artifact directory for one lockstep release version. */
export function releaseDirectory(version) {
  return join(PROJECT_ROOT, 'artifacts', `acx-harness-${version}`)
}

/** Validate and return one release version. */
export function requireReleaseVersion(value, owner) {
  if (typeof value !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(value)) {
    throw new Error(`${owner} must declare a releaseable semantic version`)
  }
  return value
}

/** Compute the lowercase SHA-256 digest for one file. */
export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** Execute the workspace's selected pnpm binary. */
export function runPnpm(args, options = {}) {
  const pnpmEntry = process.env.npm_execpath
  if (pnpmEntry === undefined) {
    throw new Error('release scripts must be invoked through pnpm')
  }
  execFileSync(process.execPath, [pnpmEntry, ...args], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, ...options.env },
    stdio: 'inherit',
  })
}

/** Read one Git command without making Git a release-time requirement. */
export function readGitValue(args) {
  try {
    return execFileSync('git', args, {
      cwd: PROJECT_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return undefined
  }
}
