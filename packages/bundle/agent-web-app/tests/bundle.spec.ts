/// <reference types="node" />
/// <reference lib="dom" />
/// <reference lib="esnext.disposable" />
import { readFileSync } from 'node:fs'
import * as yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'

interface PatchEntry {
  id?: string
  disabled?: boolean
  inject?: string[]
  config?: Record<string, unknown>
  insert?: InsertedEntry[]
}

interface InsertedEntry {
  id?: string
  name?: string
  config?: Record<string, unknown>
}

function readYaml(path: URL): unknown {
  return yaml.load(readFileSync(path, 'utf8'), { schema: entryListSchema })
}

function readBundleRows(): PatchEntry[] {
  const loaded = readYaml(new URL('../cordis.patch.yml', import.meta.url))
  expect(Array.isArray(loaded), 'bundle patch must be a top-level YAML array').toBe(true)
  return loaded as PatchEntry[]
}

describe('ACX Agent Web app bundle', () => {
  it('replaces JSONL with an independently configured SQLite provider', () => {
    const rows = readBundleRows()
    expect(rows.find(row => row.id === 'session-persistence-jsonl')?.disabled).toBe(true)

    const inserted = rows.flatMap(row => row.insert ?? [])
    expect(inserted.find(row => row.id === 'acx-agent-web-session-persistence-sqlite'))
      .toEqual({
        id: 'acx-agent-web-session-persistence-sqlite',
        name: '@deepseek-ai/dsh-session-persistence-sqlite',
        config: {
          path: {
            __jsExpr: "process.env.ACX_AGENT_WEB_DATABASE ?? dshHomePath('acx-agent-web-sessions.db')",
          },
        },
      })
  })

  it('selects only the shared runtime customer-support preset', () => {
    expect(readBundleRows().find(row => row.id === 'system-prompt')?.config).toEqual({
      persona: '',
    })

    const presetRow = readBundleRows().find(row => row.id === 'agent-presets')
    expect(presetRow).toEqual({
      id: 'agent-presets',
      inject: ['acxAgentRuntimePresetRoot'],
      config: {
        default: 'acx-customer-support',
        roots: [{
          path: { __jsExpr: 'ctx.acxAgentRuntimePresetRoot.presetRoot' },
          trust: 'system',
        }],
        includeShippedRoot: false,
        includeUserRoot: false,
      },
    })
  })

  it('mounts the host runtime before exposing its preset root', () => {
    const inserted = readBundleRows().flatMap(row => row.insert ?? [])
    expect(inserted.slice(0, 2)).toEqual([
      {
        id: 'acx-agent-runtime',
        name: '@acx/dsh-agent-runtime',
      },
      {
        id: 'acx-agent-runtime-preset-root',
        name: '@acx/dsh-agent-runtime/preset-root',
      },
    ])
  })

  it('does not compose the ACX HTTP app, transport, or another WebServer', () => {
    const rows = readBundleRows()
    const inserted = rows.flatMap(row => row.insert ?? [])
    expect(inserted.map(row => row.name)).toEqual([
      '@acx/dsh-agent-runtime',
      '@acx/dsh-agent-runtime/preset-root',
      '@deepseek-ai/dsh-session-persistence-sqlite',
    ])
    expect(readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8'))
      .not.toMatch(/dsh-agent-http|dsh-host-webserver/u)
  })
})
