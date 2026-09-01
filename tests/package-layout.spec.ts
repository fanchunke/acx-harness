import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

interface PackageManifest {
  name?: string
  dependencies?: Record<string, string>
  dsh?: {
    bundle?: {
      patch?: string
    }
  }
}

const readManifest = (path: string): PackageManifest =>
  JSON.parse(readFileSync(resolve(path), 'utf8')) as PackageManifest

describe('ACX package taxonomy', () => {
  it('uses explicit DSH package roles', () => {
    const runtime = readManifest('packages/core/agent-runtime/package.json')
    const server = readManifest('packages/transport/agent-http-server/package.json')
    const httpApp = readManifest('packages/app/agent-http/package.json')
    const webApp = readManifest('packages/app/agent-web/package.json')

    expect(runtime.name).toBe('@acx/dsh-agent-runtime')
    expect(server.name).toBe('@acx/dsh-agent-http-server')
    expect(httpApp.name).toBe('@acx/dsh-agent-http-app')
    expect(httpApp.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    expect(webApp.name).toBe('@acx/dsh-agent-web-app')
    expect(webApp.dsh?.bundle?.patch).toBe('./cordis.patch.yml')

    expect(Object.keys(runtime.dependencies ?? {}).filter(name => name.startsWith('@acx/'))).toEqual([])
    expect(Object.keys(server.dependencies ?? {}).filter(name => name.startsWith('@acx/'))).toEqual([])
    expect(Object.keys(httpApp.dependencies ?? {}).filter(name => name.startsWith('@acx/')).sort()).toEqual([
      '@acx/dsh-agent-http-server',
      '@acx/dsh-agent-runtime',
    ])
    expect(Object.keys(webApp.dependencies ?? {}).filter(name => name.startsWith('@acx/'))).toEqual([
      '@acx/dsh-agent-runtime',
    ])
    expect(Object.keys(webApp.dependencies ?? {})).not.toContain('@acx/dsh-agent-http-app')
    expect(Object.keys(webApp.dependencies ?? {})).not.toContain('@acx/dsh-agent-http-server')
    expect(Object.keys(httpApp.dependencies ?? {})).not.toContain('@acx/dsh-agent-web-app')
  })
})
