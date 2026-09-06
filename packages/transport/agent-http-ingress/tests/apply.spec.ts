import { mkdtemp, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { apply } from '../src/index.js'

interface RegisteredRoute {
  readonly path: string
  readonly handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>
}

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(async directory => rm(directory, {
    force: true,
    recursive: true,
  })))
})

async function temporaryBindingDirectory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'acx-agent-http-apply-'))
  temporaryDirectories.push(root)
  return join(root, 'bindings')
}

describe('agent HTTP plugin lifecycle', () => {
  it('initializes dependencies, serves health, and closes both routes', async () => {
    const lifecycle: string[] = []
    const routes = new Map<string, RegisteredRoute>()
    const unregister = new Map<string, ReturnType<typeof vi.fn>>()
    let cleanup: (() => Promise<void>) | undefined

    const context = {
      credentials: {
        resolve: vi.fn(async () => {
          lifecycle.push('credential')
          return { value: 'configured-token-that-is-at-least-32-bytes' }
        }),
      },
      sessionPersistence: {
        list: vi.fn(async () => {
          lifecycle.push('persistence')
          return []
        }),
        inspect: vi.fn(),
      },
      agents: {},
      acxAgentRuntime: {
        bindTurnInput: vi.fn(() => vi.fn()),
        createSetup: vi.fn(() => vi.fn()),
        hasBackend: false,
      },
      agentDefaultModel: {},
      sessions: {},
      logger: { warn: vi.fn() },
      on: vi.fn(() => vi.fn()),
      webServer: {
        register: vi.fn((route: RegisteredRoute) => {
          lifecycle.push(`route:${route.path}`)
          routes.set(route.path, route)
          const dispose = vi.fn()
          unregister.set(route.path, dispose)
          return dispose
        }),
      },
      effect: vi.fn(async (mount: () => Promise<() => Promise<void>>) => {
        cleanup = await mount()
      }),
    }

    await apply(context as unknown as Context, {
      bindingDirectory: await temporaryBindingDirectory(),
      cwd: '/runtime',
    })

    expect(lifecycle).toEqual([
      'credential',
      'persistence',
      'route:/healthz',
      'route:/v1/agent/turns',
    ])

    const health = requiredRoute(routes, '/healthz')
    const healthy = new FakeResponse()
    await health.handler({ method: 'GET' } as IncomingMessage, healthy as unknown as ServerResponse)
    expect(healthy.status).toBe(200)
    expect(healthy.json()).toEqual({ status: 'ok' })

    const wrongMethod = new FakeResponse()
    await health.handler({ method: 'POST' } as IncomingMessage, wrongMethod as unknown as ServerResponse)
    expect(wrongMethod.status).toBe(405)
    expect(wrongMethod.headers.allow).toBe('GET')

    expect(cleanup).toBeDefined()
    await cleanup?.()
    expect(unregister.get('/healthz')).toHaveBeenCalledOnce()
    expect(unregister.get('/v1/agent/turns')).toHaveBeenCalledOnce()
    const eventDisposers = context.on.mock.results.map(
      result => result.value as ReturnType<typeof vi.fn>,
    )
    expect(eventDisposers).toHaveLength(4)
    for (const dispose of eventDisposers) expect(dispose).toHaveBeenCalledOnce()

    const unavailableHealth = new FakeResponse()
    await health.handler(
      { method: 'GET' } as IncomingMessage,
      unavailableHealth as unknown as ServerResponse,
    )
    expect(unavailableHealth.status).toBe(503)

    const turns = requiredRoute(routes, '/v1/agent/turns')
    const unavailableTurn = new FakeResponse()
    await turns.handler(
      { method: 'POST' } as IncomingMessage,
      unavailableTurn as unknown as ServerResponse,
    )
    expect(unavailableTurn.status).toBe(503)
    expect(unavailableTurn.json()).toEqual({
      code: 'SERVICE_UNAVAILABLE',
      message: 'service unavailable',
    })
  })

  it('fails before persistence and route registration for an invalid startup token', async () => {
    const context = {
      credentials: { resolve: vi.fn(async () => ({ value: 'too-short' })) },
      sessionPersistence: { list: vi.fn() },
      webServer: { register: vi.fn() },
      effect: vi.fn(),
    }

    await expect(() => apply(context as unknown as Context, {
      bindingDirectory: '/runtime/bindings',
      cwd: '/runtime',
    }))
      .rejects.toThrow(/at least 32 UTF-8 bytes/)
    expect(context.sessionPersistence.list).not.toHaveBeenCalled()
    expect(context.webServer.register).not.toHaveBeenCalled()
    expect(context.effect).not.toHaveBeenCalled()
  })
})

class FakeResponse {
  public status = 0
  public readonly headers: Record<string, string> = {}
  public readonly chunks: Buffer[] = []
  public destroyed = false
  public headersSent = false
  public writableEnded = false

  public writeHead(status: number, headers: Record<string, string>): this {
    this.status = status
    Object.assign(this.headers, headers)
    this.headersSent = true
    return this
  }

  public end(chunk?: Uint8Array): this {
    if (chunk !== undefined) this.chunks.push(Buffer.from(chunk))
    this.writableEnded = true
    return this
  }

  public json(): unknown {
    return JSON.parse(Buffer.concat(this.chunks).toString('utf8'))
  }
}

function requiredRoute(routes: ReadonlyMap<string, RegisteredRoute>, path: string): RegisteredRoute {
  const route = routes.get(path)
  if (route === undefined) throw new Error(`route ${path} was not registered`)
  return route
}
