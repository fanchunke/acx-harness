/** Validate source manifests before pnpm transforms workspace references. */
export function validateReleasePackageReferences(entries, packagesByName, releaseVersion) {
  for (const { manifest } of entries) {
    if (manifest.version !== releaseVersion) {
      throw new Error(
        `${String(manifest.name)} version ${String(manifest.version)} does not match ${releaseVersion}`,
      )
    }
    for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const [dependency, specifier] of Object.entries(manifest[section] ?? {})) {
        if (!packagesByName.has(dependency)) continue
        if (specifier !== 'workspace:*' && specifier !== releaseVersion) {
          throw new Error(
            `${String(manifest.name)} ${section}.${dependency} must use workspace:* or ${releaseVersion}`,
          )
        }
      }
    }
  }
}

/** Validate that a packed manifest contains only exact lockstep ACX references. */
export function validatePackedPackageReferences(manifest, packagesByName, releaseVersion) {
  if (manifest.version !== releaseVersion) {
    throw new Error(
      `packed ${String(manifest.name)} version ${String(manifest.version)} does not match ${releaseVersion}`,
    )
  }
  for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [dependency, specifier] of Object.entries(manifest[section] ?? {})) {
      if (!packagesByName.has(dependency)) continue
      if (specifier !== releaseVersion) {
        throw new Error(
          `packed ${String(manifest.name)} ${section}.${dependency} must equal ${releaseVersion}`,
        )
      }
    }
  }
}
