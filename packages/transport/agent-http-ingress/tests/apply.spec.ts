import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { apply, IngressShutdownTimeoutError, type Config } from '../src/index.js'
import { SessionPool } from '../src/session-pool.js'
import { TurnCoordinator } from '../src/turn-coordinator.js'

interface RegisteredRoute {
  readonly path: string
  readonly handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>
}

const temporaryDirectories: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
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
  it.each([0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
    'rejects invalid shutdown deadline %s before dependency initialization', async (shutdownTimeoutMs) => {
      const context = { credentials: { resolve: vi.fn() } }
      await expect(apply(context as unknown as Context, {
        bindingDirectory: '/runtime/bindings', cwd: '/runtime', shutdownTimeoutMs,
      })).rejects.toThrow(/shutdownTimeoutMs/)
      expect(context.credentials.resolve).not.toHaveBeenCalled()
    },
  )

  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
    'rejects invalid heartbeat interval %s before dependency initialization', async (heartbeatIntervalMs) => {
      const context = { credentials: { resolve: vi.fn() } }
      await expect(apply(context as unknown as Context, {
        bindingDirectory: '/runtime/bindings', cwd: '/runtime', heartbeatIntervalMs,
      })).rejects.toThrow(/heartbeatIntervalMs/)
      expect(context.credentials.resolve).not.toHaveBeenCalled()
    },
  )

  it.each([0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
    'rejects invalid body read deadline %s before dependency initialization', async (bodyReadTimeoutMs) => {
      const context = { credentials: { resolve: vi.fn() } }
      await expect(apply(context as unknown as Context, {
        bindingDirectory: '/runtime/bindings',
        cwd: '/runtime',
        bodyReadTimeoutMs,
      })).rejects.toThrow(/bodyReadTimeoutMs must be a positive timer-safe integer/)
      expect(context.credentials.resolve).not.toHaveBeenCalled()
    },
  )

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
    expect(eventDisposers).toHaveLength(5)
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

  it('stops admission and joins turn persistence before disposing the pool once', async () => {
    const turnClose = Promise.withResolvers<void>()
    const coordinatorDispose = vi.spyOn(TurnCoordinator.prototype, 'dispose')
      .mockImplementation(() => turnClose.promise)
    const stopAccepting = vi.spyOn(SessionPool.prototype, 'stopAccepting')
    const poolDispose = vi.spyOn(SessionPool.prototype, 'dispose')
    const mounted = await mountLifecycle({ heartbeatIntervalMs: 0 })

    const closing = mounted.cleanup()
    expect(mounted.cleanup()).toBe(closing)
    expect(stopAccepting).toHaveBeenCalledOnce()
    expect(coordinatorDispose).toHaveBeenCalledOnce()
    expect(poolDispose).not.toHaveBeenCalled()
    expect(stopAccepting.mock.invocationCallOrder[0])
      .toBeLessThan(coordinatorDispose.mock.invocationCallOrder[0]!)

    turnClose.resolve()
    await closing
    expect(poolDispose).toHaveBeenCalledOnce()
    expect(mounted.context.logger.warn).not.toHaveBeenCalled()
    const unavailable = new FakeResponse()
    await requiredRoute(mounted.routes, '/v1/agent/turns').handler(
      { method: 'POST' } as IncomingMessage, unavailable as unknown as ServerResponse,
    )
    expect(unavailable.status).toBe(503)
  })

  it('bounds a hung turn barrier at the default deadline without disposing its pool', async () => {
    vi.useFakeTimers()
    const turnClose = Promise.withResolvers<void>()
    vi.spyOn(TurnCoordinator.prototype, 'dispose').mockImplementation(() => turnClose.promise)
    const poolDispose = vi.spyOn(SessionPool.prototype, 'dispose')
    const mounted = await mountLifecycle()

    const closing = mounted.cleanup()
    const rejected = expect(closing).rejects.toBeInstanceOf(IngressShutdownTimeoutError)
    let settled = false
    void closing.then(() => { settled = true }, () => { settled = true })
    await vi.advanceTimersByTimeAsync(29_999)
    expect(settled).toBe(false)
    expect(poolDispose).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await rejected
    expect(mounted.cleanup()).toBe(closing)
    expect(mounted.context.logger.warn).toHaveBeenCalled()

    // A failure arriving after the timeout is still observed and remains private.
    turnClose.reject(new Error('private persistence details'))
    await vi.advanceTimersByTimeAsync(0)
    expect(poolDispose).not.toHaveBeenCalled()
    expect(JSON.stringify(mounted.context.logger.warn.mock.calls)).not.toContain('private persistence details')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('uses the remaining global budget when pool cleanup starts late', async () => {
    vi.useFakeTimers()
    const turnClose = Promise.withResolvers<void>()
    const poolClose = Promise.withResolvers<void>()
    vi.spyOn(TurnCoordinator.prototype, 'dispose').mockImplementation(() => turnClose.promise)
    const originalDispose = SessionPool.prototype.dispose
    let disposeOwnedPool: (() => Promise<void>) | undefined
    const poolDispose = vi.spyOn(SessionPool.prototype, 'dispose').mockImplementation(function (this: SessionPool) {
      disposeOwnedPool = () => originalDispose.call(this)
      return poolClose.promise
    })
    const mounted = await mountLifecycle({ shutdownTimeoutMs: 50 })
    try {
      const closing = mounted.cleanup()
      const rejected = expect(closing).rejects.toMatchObject({
        name: 'IngressShutdownTimeoutError',
        message: 'ACX ingress shutdown timed out; cleanup is incomplete',
      })
      await vi.advanceTimersByTimeAsync(30)
      turnClose.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(poolDispose).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(20)
      await rejected
      poolClose.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(mounted.cleanup()).toBe(closing)
      expect(poolDispose).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      turnClose.resolve()
      poolClose.resolve()
      await disposeOwnedPool?.()
    }
  })

  it('includes a pending authentication handler in the shutdown budget', async () => {
    vi.useFakeTimers()
    const mounted = await mountLifecycle({ shutdownTimeoutMs: 25 })
    const credential = Promise.withResolvers<{ value: string }>()
    mounted.context.credentials.resolve.mockImplementationOnce(() => credential.promise)
    const acquire = vi.spyOn(SessionPool.prototype, 'acquire')
    const request = Object.assign(new EventEmitter(), {
      method: 'POST', aborted: false,
      headers: { authorization: 'Bearer configured-token-that-is-at-least-32-bytes' },
    })
    const response = new FakeResponse()
    const handled = requiredRoute(mounted.routes, '/v1/agent/turns').handler(
      request as unknown as IncomingMessage, response as unknown as ServerResponse,
    )
    const closing = mounted.cleanup()
    const rejected = expect(closing).rejects.toBeInstanceOf(IngressShutdownTimeoutError)

    expect(response.destroyed).toBe(true)
    await vi.advanceTimersByTimeAsync(25)
    await rejected
    credential.resolve({ value: 'configured-token-that-is-at-least-32-bytes' })
    await handled
    expect(acquire).not.toHaveBeenCalled()
    expect(response.headersSent).toBe(false)
    expect(request.listenerCount('aborted')).toBe(0)
    expect(response.listenerCount('close')).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})

async function mountLifecycle(config: Partial<Config> = {}) {
  const routes = new Map<string, RegisteredRoute>()
  let cleanup: (() => Promise<void>) | undefined
  const context = {
    credentials: { resolve: vi.fn(async () => ({ value: 'configured-token-that-is-at-least-32-bytes' })) },
    sessionPersistence: { list: vi.fn(async () => []), inspect: vi.fn() },
    agents: {},
    acxAgentRuntime: {
      bindTurnInput: vi.fn(() => vi.fn()), createSetup: vi.fn(() => vi.fn()), hasBackend: false,
    },
    agentDefaultModel: {},
    sessions: {},
    logger: { warn: vi.fn() },
    on: vi.fn(() => vi.fn()),
    webServer: {
      register: vi.fn((route: RegisteredRoute) => {
        routes.set(route.path, route)
        return vi.fn()
      }),
    },
    effect: vi.fn(async (mount: () => Promise<() => Promise<void>>) => { cleanup = await mount() }),
  }
  await apply(context as unknown as Context, {
    bindingDirectory: await temporaryBindingDirectory(), cwd: '/runtime', ...config,
  })
  return {
    context, routes,
    cleanup(): Promise<void> {
      if (cleanup === undefined) throw new Error('lifecycle cleanup was not registered')
      return cleanup()
    },
  }
}

class FakeResponse extends EventEmitter {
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

  public destroy(): this {
    this.destroyed = true
    this.emit('close')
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
