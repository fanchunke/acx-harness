import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { load } from 'js-yaml'
import { describe, expect, it } from 'vitest'

interface PackageManifest {
  name?: string
  version?: string
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  dsh?: {
    bundle?: {
      patch?: string
    }
  }
}

const readManifest = (path: string): PackageManifest =>
  JSON.parse(readFileSync(resolve(path), 'utf8')) as PackageManifest

const packageManifestPaths = [
  'packages/agent/runtime/package.json',
  'packages/transport/agent-http-ingress/package.json',
  'packages/bundle/agent-http-app/package.json',
  'packages/bundle/agent-web-app/package.json',
] as const

describe('ACX package taxonomy', () => {
  it('publishes one agent runtime, one ingress, and two independent app bundles', () => {
    const runtime = readManifest('packages/agent/runtime/package.json')
    const ingress = readManifest('packages/transport/agent-http-ingress/package.json')
    const httpApp = readManifest('packages/bundle/agent-http-app/package.json')
    const webApp = readManifest('packages/bundle/agent-web-app/package.json')

    expect(runtime.name).toBe('@acx/dsh-agent-runtime')
    expect(runtime.dsh?.bundle).toBeUndefined()
    expect(ingress.name).toBe('@acx/dsh-agent-http-ingress')
    expect(ingress.dsh?.bundle).toBeUndefined()
    expect(httpApp.name).toBe('@acx/dsh-agent-http-app')
    expect(httpApp.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    expect(webApp.name).toBe('@acx/dsh-agent-web-app')
    expect(webApp.dsh?.bundle?.patch).toBe('./cordis.patch.yml')

    expect(Object.keys(runtime.dependencies ?? {}).filter(name => name.startsWith('@acx/'))).toEqual([])
    expect(Object.keys(ingress.dependencies ?? {}).filter(name => name.startsWith('@acx/'))).toEqual([])
    expect(Object.keys(ingress.peerDependencies ?? {}).filter(name => name.startsWith('@acx/'))).toEqual([
      '@acx/dsh-agent-runtime',
    ])
    expect(Object.keys(httpApp.dependencies ?? {}).filter(name => name.startsWith('@acx/'))).toEqual([
      '@acx/dsh-agent-http-ingress',
      '@acx/dsh-agent-runtime',
    ])
    expect(Object.keys(webApp.dependencies ?? {}).filter(name => name.startsWith('@acx/'))).toEqual([
      '@acx/dsh-agent-runtime',
    ])
    expect(Object.keys(webApp.dependencies ?? {})).not.toContain('@acx/dsh-agent-http-app')
    expect(Object.keys(webApp.dependencies ?? {})).not.toContain('@acx/dsh-agent-http-ingress')
    expect(Object.keys(httpApp.dependencies ?? {})).not.toContain('@acx/dsh-agent-web-app')
  })

  it('installs and overrides the runtime and ingress before the HTTP app bundle', () => {
    const dockerfile = readFileSync(resolve('Dockerfile'), 'utf8')
    const profileWorkspace = readFileSync(resolve('deploy/profile-pnpm-workspace.yaml'), 'utf8')
    const firstPluginAddStart = dockerfile.indexOf(
      'RUN pnpm exec dsh plugin --profile acx-agent-http add',
    )
    const firstPluginAddEnd = dockerfile.indexOf(
      'RUN pnpm exec dsh plugin --profile acx-agent-http add /opt/acx-packages/app.tgz',
      firstPluginAddStart + 1,
    )
    const firstPluginAdd = dockerfile.slice(
      firstPluginAddStart,
      firstPluginAddEnd,
    )
    expect(firstPluginAddStart).toBeGreaterThanOrEqual(0)
    expect(firstPluginAddEnd).toBeGreaterThan(firstPluginAddStart)
    expect(dockerfile.indexOf('COPY deploy/profile-pnpm-workspace.yaml'))
      .toBeLessThan(dockerfile.indexOf('RUN pnpm exec dsh plugin --profile acx-agent-http add'))

    const runtimePosition = firstPluginAdd.indexOf('/opt/acx-packages/runtime.tgz')
    const ingressPosition = firstPluginAdd.indexOf('/opt/acx-packages/ingress.tgz')
    expect(runtimePosition).toBeGreaterThanOrEqual(0)
    expect(ingressPosition).toBeGreaterThan(runtimePosition)
    expect(profileWorkspace).toContain(
      "'@acx/dsh-agent-runtime': file:/opt/acx-packages/runtime.tgz",
    )
    expect(profileWorkspace).toContain(
      "'@acx/dsh-agent-http-ingress': file:/opt/acx-packages/ingress.tgz",
    )
    expect(firstPluginAdd).not.toContain('/opt/acx-packages/app.tgz')
  })

  it('uses exact workspace links for every published ACX dependency', () => {
    const manifests = packageManifestPaths.map(readManifest)
    const packageNames = new Set(manifests.map(manifest => manifest.name))

    for (const manifest of manifests) {
      for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies'] as const) {
        for (const [dependency, specifier] of Object.entries(manifest[section] ?? {})) {
          if (!packageNames.has(dependency)) continue
          expect(
            specifier,
            `${String(manifest.name)} ${section}.${dependency} must pack to one exact lockstep version`,
          ).toBe('workspace:*')
        }
      }
    }
  })

  it('locks only the current four package importers', () => {
    const lock = load(readFileSync(resolve('pnpm-lock.yaml'), 'utf8')) as {
      importers?: Record<string, unknown>
    }
    const packageImporters = Object.keys(lock.importers ?? {})
      .filter(path => path.startsWith('packages/'))
      .sort()

    expect(packageImporters).toEqual(packageManifestPaths
      .map(path => path.replace(/\/package\.json$/u, ''))
      .sort())
  })

  it('packs Docker artifacts directly to version-independent names', () => {
    const dockerfile = readFileSync(resolve('Dockerfile'), 'utf8')

    expect(dockerfile).toContain('pack --out /out/runtime.tgz')
    expect(dockerfile).toContain('pack --out /out/ingress.tgz')
    expect(dockerfile).toContain('pack --out /out/app.tgz')
    for (const artifact of [
      'runtime',
      'ingress',
      'app',
    ]) {
      expect(dockerfile).toContain(
        `COPY --from=build /out/${artifact}.tgz /opt/acx-packages/${artifact}.tgz`,
      )
    }
    expect(dockerfile).not.toMatch(/acx-dsh-[\w-]+-\d+\.\d+\.\d+(?:-[\w.-]+)?\.tgz/u)
    expect(dockerfile).toContain('COPY deploy/runtime-pnpm-lock.yaml ./pnpm-lock.yaml')
    expect(dockerfile).toContain('RUN pnpm install --prod --frozen-lockfile')
  })

  it('pins the complete container DSH family to one release', () => {
    const runtimeManifest = readManifest('deploy/runtime-package.json')
    const runtimeVersion = runtimeManifest.dependencies?.['@deepseek-ai/dsh']
    if (runtimeVersion === undefined) throw new Error('container runtime must depend on @deepseek-ai/dsh')
    const runtimeWorkspace = load(readFileSync(resolve('deploy/runtime-pnpm-workspace.yaml'), 'utf8')) as {
      overrides?: Record<string, string>
    }
    const profileWorkspace = load(readFileSync(resolve('deploy/profile-pnpm-workspace.yaml'), 'utf8')) as {
      overrides?: Record<string, string>
    }
    const rootLock = load(readFileSync(resolve('pnpm-lock.yaml'), 'utf8')) as {
      packages?: Record<string, unknown>
      snapshots?: Record<string, unknown>
    }
    const runtimeLock = load(readFileSync(resolve('deploy/runtime-pnpm-lock.yaml'), 'utf8')) as {
      packages?: Record<string, unknown>
      snapshots?: Record<string, unknown>
    }
    const rootReferences = [...Object.keys(rootLock.packages ?? {}), ...Object.keys(rootLock.snapshots ?? {})]
      .map(parseDshLockKey)
      .filter(reference => reference !== undefined)
    const runtimeReferences = [
      ...Object.keys(runtimeLock.packages ?? {}),
      ...Object.keys(runtimeLock.snapshots ?? {}),
    ].map(parseDshLockKey).filter(reference => reference !== undefined)
    expect(rootReferences.length).toBeGreaterThan(0)
    expect(runtimeReferences.length).toBeGreaterThan(0)
    const expectedNames = [...new Set(rootReferences.map(reference => reference.name))].sort()

    for (const reference of [...rootReferences, ...runtimeReferences]) {
      expect(reference.version, reference.name).toBe(runtimeVersion)
    }
    for (const [owner, overrides] of [
      ['runtime', runtimeWorkspace.overrides],
      ['profile', profileWorkspace.overrides],
    ] as const) {
      const actualNames = Object.keys(overrides ?? {}).filter(isDshPackageName).sort()
      expect(actualNames, `${owner} DSH override names`).toEqual(expectedNames)
      for (const name of actualNames) {
        expect(overrides?.[name], `${owner} ${name} override`).toBe(runtimeVersion)
      }
    }
  })

  it('rejects workspace protocols that publish an ACX version range', async () => {
    // @ts-expect-error Release scripts are plain JavaScript modules executed by Node.js.
    const policy = await import('../scripts/release-package-policy.mjs') as {
      validateReleasePackageReferences(
        entries: readonly { directory: string; manifest: PackageManifest }[],
        packagesByName: ReadonlyMap<string, { directory: string; manifest: PackageManifest }>,
        version: string,
      ): void
      validatePackedPackageReferences(
        manifest: PackageManifest,
        packagesByName: ReadonlyMap<string, unknown>,
        version: string,
      ): void
    }
    const safe = {
      directory: '/release/consumer',
      manifest: {
        name: '@acx/dsh-consumer',
        version: '2.3.4',
        peerDependencies: { '@acx/dsh-provider': 'workspace:*' },
      },
    }
    const provider = {
      directory: '/release/provider',
      manifest: { name: '@acx/dsh-provider', version: '2.3.4' },
    }
    const entries = [safe, provider]
    const byName = new Map(entries.map(entry => [entry.manifest.name, entry]))

    expect(() => policy.validateReleasePackageReferences(entries, byName, '2.3.4')).not.toThrow()

    safe.manifest.peerDependencies['@acx/dsh-provider'] = 'workspace:^'
    expect(() => policy.validateReleasePackageReferences(entries, byName, '2.3.4')).toThrow(
      '@acx/dsh-consumer peerDependencies.@acx/dsh-provider must use workspace:* or 2.3.4',
    )

    safe.manifest.peerDependencies['@acx/dsh-provider'] = '2.3.4'
    expect(() => policy.validatePackedPackageReferences(safe.manifest, byName, '2.3.4')).not.toThrow()
    safe.manifest.peerDependencies['@acx/dsh-provider'] = '^2.3.4'
    expect(() => policy.validatePackedPackageReferences(safe.manifest, byName, '2.3.4')).toThrow(
      'packed @acx/dsh-consumer peerDependencies.@acx/dsh-provider must equal 2.3.4',
    )
  })
})

function parseDshLockKey(key: string): { readonly name: string; readonly version: string } | undefined {
  const versionSeparator = key.indexOf('@', 1)
  if (versionSeparator <= 0) return undefined
  const name = key.slice(0, versionSeparator)
  if (!isDshPackageName(name)) return undefined
  return {
    name,
    version: key.slice(versionSeparator + 1).split('(', 1)[0] ?? '',
  }
}

function isDshPackageName(name: string): boolean {
  return name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')
}
