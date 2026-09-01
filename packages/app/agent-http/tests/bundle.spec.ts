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
  config?: Record<string, unknown>
  insert?: InsertedEntry[]
}

interface InsertedEntry {
  id?: string
  name?: string
  inject?: string[]
  config?: Record<string, unknown>
}

function readBundleRows(): PatchEntry[] {
  const patchPath = new URL('../cordis.patch.yml', import.meta.url)
  const loaded = yaml.load(readFileSync(patchPath, 'utf8'), { schema: entryListSchema })
  expect(Array.isArray(loaded), 'bundle patch must be a top-level YAML array').toBe(true)
  return loaded as PatchEntry[]
}

describe('ACX agent HTTP app bundle patch', () => {
  it('disables JSONL persistence and every unused coding capability', () => {
    const rows = readBundleRows()
    const disabledIds = new Set(rows.filter((row): row is PatchEntry & { id: string } => row.id !== undefined && row.disabled === true)
      .map(row => row.id))
    expect(disabledIds).toEqual(new Set([
      'session-persistence-jsonl',
      'session-title-llm',
      'user-questions',
      'plugin-package-inventory-deepseek',
      'jobs',
      'llm-pi-ai',
      'session-telemetry-otel',
      'subprocess',
      'sandbox',
      'sandbox-policy',
      'bash-sandbox',
      'pwsh-sandbox',
      'approval',
      'permission',
      'shell-env',
      'tool-bash',
      'tool-pwsh',
      'tool-jobs',
      'fs-observation-policy',
      'tool-fs',
      'tool-fs-search',
      'agent-instructions',
      'skill',
      'skill-filesystem',
      'skill-badge',
      'tool-skill',
      'commands',
      'command-feedback',
      'goal',
      'goal-round-driver',
      'command-goal',
      'plan-mode',
      'command-compact',
      'subagent',
      'subagent-spawn-in-process',
      'subagent-fork-in-process',
      'tool-subagent-control',
      'tool-subagent-list-agents',
      'tool-subagent',
      'tool-subagent-fork',
      'tool-subagent-report',
      'workflow-worker-thread',
      'tool-workflow',
      'tool-result-pruner',
      'tool-todo',
      'tool-goal',
      'tool-ralph',
      'tool-str-replace-editor',
      'repeat-tool-reminder',
      'web',
      'web-search-deepseek',
      'web-fetch-http',
      'tool-web',
      'fs-sandbox',
    ]))
  })

  it('neutralizes the upstream coding persona and pins the default model', () => {
    const rows = readBundleRows()
    expect(rows.find(row => row.id === 'system-prompt')?.config).toEqual({
      persona: '',
    })
    expect(rows.find(row => row.id === 'agent-default-model')?.config).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
    })
  })

  it('inserts the shared runtime, startup, SQLite, web server, and HTTP server exactly once', () => {
    const inserted = readBundleRows().flatMap(row => row.insert ?? [])
    expect(inserted.filter(row => row.id === 'acx-agent-runtime')).toHaveLength(1)
    expect(inserted.filter(row => row.id === 'acx-agent-http-app-startup')).toHaveLength(1)
    expect(inserted.filter(row => row.id === 'acx-session-persistence-sqlite')).toHaveLength(1)
    expect(inserted.filter(row => row.id === 'acx-agent-http-webserver')).toHaveLength(1)
    expect(inserted.filter(row => row.id === 'acx-agent-http-server')).toHaveLength(1)

    expect(inserted.find(row => row.id === 'acx-agent-runtime')?.name)
      .toBe('@acx/dsh-agent-runtime')
    expect(inserted.find(row => row.id === 'acx-agent-http-app-startup')?.name)
      .toBe('@acx/dsh-agent-http-app')
    expect(inserted.find(row => row.id === 'acx-session-persistence-sqlite'))
      .toMatchObject({
        name: '@deepseek-ai/dsh-session-persistence-sqlite',
        inject: ['acxAgentHttpAppStartup'],
        config: { path: { __jsExpr: 'ctx.acxAgentHttpAppStartup.database' } },
      })
    expect(inserted.find(row => row.id === 'acx-agent-http-webserver'))
      .toMatchObject({
        name: '@deepseek-ai/dsh-host-webserver',
        inject: ['acxAgentHttpAppStartup'],
        config: {
          host: { __jsExpr: 'ctx.acxAgentHttpAppStartup.host' },
          port: { __jsExpr: 'ctx.acxAgentHttpAppStartup.port' },
          compression: 'none',
        },
      })
    expect(inserted.find(row => row.id === 'acx-agent-http-server'))
      .toMatchObject({
        name: '@acx/dsh-agent-http-server',
        inject: ['acxAgentHttpAppStartup', 'loader'],
        config: {
          credentialRef: 'ACX_AGENT_HTTP_TOKEN',
          cwd: { __jsExpr: 'process.cwd()' },
          maxBodyBytes: 65536,
        },
      })
  })
})
