/// <reference types="node" />
/// <reference lib="dom" />
/// <reference lib="esnext.disposable" />
import { existsSync, readFileSync } from 'node:fs'
import * as yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import {
  ACX_AGENT_RUNTIME_PRESET_ROOT_SERVICE,
  PRESET_ROOT,
  apply,
  type AgentRuntimePresetRootResources,
} from '../src/preset-root.js'

function readYaml(path: URL): unknown {
  return yaml.load(readFileSync(path, 'utf8'), { schema: entryListSchema })
}

describe('ACX agent runtime resources', () => {
  it('publishes the installed package preset root', () => {
    const ctx = new Context()
    apply(ctx)

    expect(ctx.get(ACX_AGENT_RUNTIME_PRESET_ROOT_SERVICE) as AgentRuntimePresetRootResources)
      .toEqual({ presetRoot: PRESET_ROOT })
    expect(existsSync(`${PRESET_ROOT}/acx-customer-support/agent.cordis.yml`)).toBe(true)
    expect(existsSync(`${PRESET_ROOT}/acx-customer-support/preset.yml`)).toBe(true)
  })

  it('ships only the package-owned preset assets and subpath export', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
      exports?: Record<string, unknown>
      files?: string[]
      peerDependencies?: Record<string, string>
    }

    expect(manifest.files).toContain('presets')
    expect(Object.keys(manifest.exports ?? {})).toEqual(['.', './preset-root', './package.json'])
    expect(manifest.dependencies).toBeUndefined()
    expect(manifest.peerDependencies?.['@deepseek-ai/dsh-system-prompt'])
      .toBe('0.1.2-alpha.2')
    expect(manifest.devDependencies?.['@deepseek-ai/dsh-system-prompt'])
      .toBe('0.1.2-alpha.2')

    expect(readYaml(new URL('../presets/acx-customer-support/agent.cordis.yml', import.meta.url)))
      .toEqual([{
        id: 'acx-agent-runtime',
        name: '@acx/dsh-agent-runtime',
      }])
    expect(yaml.load(readFileSync(new URL('../presets/acx-customer-support/preset.yml', import.meta.url), 'utf8')))
      .toEqual({
        name: 'ACX Customer Support',
        description: 'Base ACX customer-support preset that starts with the shared support persona only.',
        order: 10,
      })
  })
})
