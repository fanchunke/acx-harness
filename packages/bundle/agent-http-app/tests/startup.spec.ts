/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { internals, provideCmdline } from '@deepseek-ai/dsh-cmdline'
import {
  ACX_AGENT_HTTP_APP_STARTUP_SERVICE,
  apply,
  type AgentHttpAppStartupValues,
} from '../src/index.js'

interface StartedApp {
  ctx: Context
  exits: number[]
  output(): string
  values: AgentHttpAppStartupValues | undefined
}

afterEach(() => {
  internals.stdout = process.stdout
  internals.stderr = process.stderr
})

function startApp(args: string[]): StartedApp {
  const ctx = new Context()
  const exits: number[] = []
  let output = ''
  const capture = { write: (chunk: string) => { output += chunk; return true } }
  internals.stdout = capture
  internals.stderr = capture
  provideCmdline(ctx, {
    args,
    exit: code => void exits.push(code),
  })
  apply(ctx)
  return {
    ctx,
    exits,
    output: () => output,
    values: ctx.get(ACX_AGENT_HTTP_APP_STARTUP_SERVICE) as AgentHttpAppStartupValues | undefined,
  }
}

describe('ACX agent HTTP app startup', () => {
  it('prints help without publishing startup values', () => {
    const started = startApp(['--help'])
    expect(started.output()).toContain('dsh --profile acx-agent-http')
    expect(started.values).toBeUndefined()
    expect(started.exits).toEqual([0])
  })

  it('rejects a missing database path', () => {
    const started = startApp([])
    expect(started.values).toBeUndefined()
    expect(started.exits).toEqual([1])
    expect(started.output()).toContain("required option '--database <absolute-path>' not specified")
  })

  it('rejects a relative database path', () => {
    const started = startApp(['--database', 'relative.db'])
    expect(started.values).toBeUndefined()
    expect(started.exits).toEqual([1])
    expect(started.output()).toContain('--database must be absolute')
  })

  it('rejects an unsupported host', () => {
    const started = startApp(['--database', '/data/sessions.db', '--host', 'localhost'])
    expect(started.values).toBeUndefined()
    expect(started.exits).toEqual([1])
    expect(started.output()).toContain('--host must be 127.0.0.1 or 0.0.0.0')
  })

  it('rejects a non-numeric port', () => {
    const started = startApp(['--database', '/data/sessions.db', '--port', 'abc'])
    expect(started.values).toBeUndefined()
    expect(started.exits).toEqual([1])
    expect(started.output()).toContain('--port must be a number')
  })

  it('rejects a port above 65535', () => {
    const started = startApp(['--database', '/data/sessions.db', '--port', '65536'])
    expect(started.values).toBeUndefined()
    expect(started.exits).toEqual([1])
    expect(started.output()).toContain('--port must be between 0 and 65535')
  })

  it('defaults host and port when omitted', () => {
    const started = startApp(['--database', '/data/sessions.db'])
    expect(started.values).toEqual({
      host: '127.0.0.1',
      port: 8080,
      database: '/data/sessions.db',
      bindingDirectory: '/data/sessions.db.bindings',
    })
    expect(started.exits).toEqual([])
  })

  it('publishes explicit host, port, and database values', () => {
    const started = startApp([
      '--host', '0.0.0.0',
      '--port', '0',
      '--database', '/data/sessions.db',
    ])
    expect(started.values).toEqual({
      host: '0.0.0.0',
      port: 0,
      database: '/data/sessions.db',
      bindingDirectory: '/data/sessions.db.bindings',
    })
    expect(started.exits).toEqual([])
  })

  it('declares and exports the bundle patch file', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      dsh?: { bundle?: { patch?: string } }
      exports?: Record<string, unknown>
    }
    expect(manifest.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    expect(manifest.exports).toHaveProperty('./cordis.patch.yml')
  })
})
