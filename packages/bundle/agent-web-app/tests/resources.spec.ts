/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('ACX Agent Web app package', () => {
  it('ships only its bundle patch and depends only on the shared ACX runtime', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      dsh?: { bundle?: { patch?: string } }
      dependencies?: Record<string, string>
      files?: string[]
      main?: string
    }

    expect(manifest.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    expect(manifest.files).toEqual(['cordis.patch.yml'])
    expect(manifest.main).toBeUndefined()
    expect(Object.keys(manifest.dependencies ?? {}).filter(name => name.startsWith('@acx/')))
      .toEqual(['@acx/dsh-agent-runtime'])
  })
})
