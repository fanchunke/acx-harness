import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  PROJECT_ROOT,
  readJson,
  readWorkspacePackages,
  requireReleaseVersion,
  runPnpm,
} from './release-lib.mjs'

const version = requireReleaseVersion(process.argv[2], 'version argument')
const rootPath = join(PROJECT_ROOT, 'package.json')
const rootManifest = readJson(rootPath)
const packages = readWorkspacePackages()
const oldVersions = new Map(packages.map(entry => [entry.manifest.name, entry.manifest.version]))

rootManifest.version = version
const updates = [{ path: rootPath, manifest: rootManifest }]
for (const { directory, manifest } of packages) {
  manifest.version = version
  for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [dependency, specifier] of Object.entries(manifest[section] ?? {})) {
      const oldDependencyVersion = oldVersions.get(dependency)
      if (oldDependencyVersion === undefined || String(specifier).startsWith('workspace:')) continue
      if (specifier !== oldDependencyVersion) {
        throw new Error(
          `${manifest.name} ${section}.${dependency} is not a lockstep version or workspace specifier`,
        )
      }
      manifest[section][dependency] = version
    }
  }
  updates.push({ path: join(directory, 'package.json'), manifest })
}

for (const update of updates) {
  writeFileSync(update.path, `${JSON.stringify(update.manifest, null, 2)}\n`)
}
runPnpm(['install', '--lockfile-only'])
