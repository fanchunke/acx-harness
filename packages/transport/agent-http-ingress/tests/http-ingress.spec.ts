import { EventEmitter } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createTurnHandler,
  SessionAgentBusyError,
  SessionBindingMismatchError,
  SessionBindingUnverifiedError,
  type TurnHandlerDependencies,
} from '../src/index.js'

const TOKEN = 'acx-test-token-that-is-at-least-32-bytes'
const VALID_REQUEST = {
  requestId: 'req-1',
  sessionId: '0198f0c7-4a7c-7b24-9b6f-3e196d2cb4a1',
  tenantId: 'tenant-1',
  appId: 'app-1',
  userId: 'user-1',
  channel: 'web',
  message: 'hello',
  metadata: { locale: 'zh-CN' },
}

interface RunningServer {
  origin: string
  close(): Promise<void>
}

const runningServers: RunningServer[] = []

afterEach(async () => {
  await Promise.all(runningServers.splice(0).map(server => server.close()))
})

function dependencies(overrides: Partial<TurnHandlerDependencies> = {}): TurnHandlerDependencies {
  const lease = {
    agent: vi.fn(async () => ({ agent: {} } as AgentHandle)),
    release: vi.fn(),
  }
  return {
    pool: { acquire: vi.fn(() => lease) },
    coordinator: {
      run: vi.fn(async (_handle, request, writer) => {
        await writer.send({
          event: 'turn.accepted',
          data: { requestId: request.requestId, sessionId: request.sessionId, turnId: 1 },
        })
        await writer.send({ event: 'assistant.delta', data: { text: 'Hello' } })
        await writer.send({ event: 'turn.completed', data: { reason: 'completed' } })
        await writer.end()
      }),
    },
    maxBodyBytes: 65_536,
    resolveToken: vi.fn(async () => TOKEN),
    requiresBackendAccess: vi.fn(() => false),
    reportUnexpected: vi.fn(),
    ...overrides,
  }
}

async function start(deps: TurnHandlerDependencies): Promise<RunningServer> {
  const server = createServer(createTurnHandler(deps))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address() as AddressInfo
  const running = {
    origin: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close(error => error === undefined ? resolve() : reject(error))
      })
    },
  }
  runningServers.push(running)
  return running
}

function turnRequest(origin: string, init: RequestInit = {}): Promise<Response> {
  const { body, headers, ...rest } = init
  return fetch(`${origin}/v1/agent/turns`, {
    method: 'POST',
    ...rest,
    headers: {
      accept: 'text/event-stream',
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      ...headers,
    },
    body: body ?? JSON.stringify(VALID_REQUEST),
  })
}

function stalledBodyConnection() {
  const iterator = {
    next: vi.fn(() => new Promise<IteratorResult<Uint8Array>>(() => {})),
    return: vi.fn(async () => ({ done: true, value: undefined })),
  }
  const request = Object.assign(new EventEmitter(), {
    aborted: false,
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      accept: 'text/event-stream',
      'content-type': 'application/json',
    },
    iterator: vi.fn(() => iterator),
    destroy: vi.fn(),
  })
  const response = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    shouldKeepAlive: true,
    writeHead: vi.fn((_status: number, _headers: Record<string, string>) => {}),
    end: vi.fn((_chunk?: Uint8Array) => {}),
    destroy: vi.fn<() => void>(),
  })
  response.destroy.mockImplementation(() => {
    response.destroyed = true
    response.emit('close')
  })
  return { request, response, iterator }
}

describe('agent HTTP turn handler', () => {
  it('does no authentication or session work when shutdown has already begun', async () => {
    const shutdown = new AbortController()
    shutdown.abort()
    const deps = dependencies({ shutdownSignal: shutdown.signal })
    const { request, response } = stalledBodyConnection()

    await createTurnHandler(deps)(request as unknown as IncomingMessage, response as unknown as ServerResponse)

    expect(response.destroy).toHaveBeenCalledOnce()
    expect(deps.resolveToken).not.toHaveBeenCalled()
    expect(request.iterator).not.toHaveBeenCalled()
    expect(deps.pool.acquire).not.toHaveBeenCalled()
  })

  it('closes pending authentication on shutdown and ignores a late credential result', async () => {
    const credential = Promise.withResolvers<string>()
    const shutdown = new AbortController()
    const removeListener = vi.spyOn(shutdown.signal, 'removeEventListener')
    const deps = dependencies({ shutdownSignal: shutdown.signal, resolveToken: () => credential.promise })
    const { request, response } = stalledBodyConnection()
    const handled = createTurnHandler(deps)(request as unknown as IncomingMessage, response as unknown as ServerResponse)

    shutdown.abort()
    expect(response.destroy).toHaveBeenCalledOnce()
    credential.resolve(TOKEN)
    await handled

    expect(request.iterator).not.toHaveBeenCalled()
    expect(deps.pool.acquire).not.toHaveBeenCalled()
    expect(response.writeHead).not.toHaveBeenCalled()
    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
  })

  it('interrupts a stalled body during shutdown and clears its read timer', async () => {
    vi.useFakeTimers()
    try {
      const shutdown = new AbortController()
      const deps = dependencies({ shutdownSignal: shutdown.signal })
      const { request, response, iterator } = stalledBodyConnection()
      const handled = createTurnHandler(deps)(request as unknown as IncomingMessage, response as unknown as ServerResponse)
      await vi.advanceTimersByTimeAsync(0)
      expect(iterator.next).toHaveBeenCalledOnce()

      shutdown.abort()
      await handled

      expect(iterator.return).toHaveBeenCalledOnce()
      expect(response.destroy).toHaveBeenCalledOnce()
      expect(response.writeHead).not.toHaveBeenCalled()
      expect(deps.pool.acquire).not.toHaveBeenCalled()
      expect(request.listenerCount('aborted')).toBe(0)
      expect(response.listenerCount('close')).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels pending Agent acquisition without starting a turn when the handle arrives late', async () => {
    vi.useFakeTimers()
    try {
      const shutdown = new AbortController()
      const created = Promise.withResolvers<AgentHandle>()
      let acquiredSignal: AbortSignal | undefined
      const lease = {
        agent: vi.fn((signal: AbortSignal) => { acquiredSignal = signal; return created.promise }),
        release: vi.fn(),
      }
      const deps = dependencies({ shutdownSignal: shutdown.signal, pool: { acquire: vi.fn(() => lease) } })
      const { request, response, iterator } = stalledBodyConnection()
      iterator.next.mockResolvedValueOnce({ done: false, value: Buffer.from(JSON.stringify(VALID_REQUEST)) })
        .mockResolvedValueOnce({ done: true, value: undefined })
      const handled = createTurnHandler(deps)(request as unknown as IncomingMessage, response as unknown as ServerResponse)
      await vi.advanceTimersByTimeAsync(0)
      expect(lease.agent).toHaveBeenCalledOnce()

      shutdown.abort()
      expect(acquiredSignal?.aborted).toBe(true)
      created.resolve({ agent: {} } as AgentHandle)
      await handled

      expect(response.destroy).toHaveBeenCalledOnce()
      expect(deps.coordinator.run).not.toHaveBeenCalled()
      expect(response.writeHead).not.toHaveBeenCalled()
      expect(lease.release).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('serializes tool progress and heartbeats before the terminal event', async () => {
    const { request, response, iterator } = stalledBodyConnection()
    iterator.next.mockResolvedValueOnce({ done: false, value: Buffer.from(JSON.stringify(VALID_REQUEST)) })
      .mockResolvedValueOnce({ done: true, value: undefined })
    const frames: string[] = []
    Object.assign(response, {
      flushHeaders: vi.fn(),
      write: vi.fn((frame: string) => { frames.push(frame); return true }),
    })
    const accepted = {
      requestId: VALID_REQUEST.requestId, sessionId: VALID_REQUEST.sessionId, turnId: 1,
    }
    const called = {
      ...accepted, step: 1, toolCallId: 'T1', toolName: 'knowledge_search', status: 'called',
    } as const
    const completed = { ...called, status: 'completed' } as const
    const deps = dependencies({
      coordinator: {
        run: vi.fn(async (_handle, _request, writer) => {
          expect(writer.heartbeat).toEqual(expect.any(Function))
          await writer.send({ event: 'turn.accepted', data: accepted })
          await writer.send({ event: 'tool.progress', data: called })
          await writer.heartbeat?.()
          await writer.send({ event: 'tool.progress', data: completed })
          await writer.send({ event: 'turn.completed', data: { reason: 'completed' } })
          await expect(writer.send({ event: 'tool.progress', data: completed }))
            .rejects.toThrow('SSE terminal event has already been queued')
          await writer.heartbeat?.()
          await writer.end()
        }),
      },
    })

    await createTurnHandler(deps)(request as unknown as IncomingMessage, response as unknown as ServerResponse)

    expect(frames).toEqual([
      `event: turn.accepted\ndata: ${JSON.stringify(accepted)}\n\n`,
      `event: tool.progress\ndata: ${JSON.stringify(called)}\n\n`,
      ': heartbeat\n\n',
      `event: tool.progress\ndata: ${JSON.stringify(completed)}\n\n`,
      'event: turn.completed\ndata: {"reason":"completed"}\n\n',
    ])
    expect(response.end).toHaveBeenCalledOnce()
  })

  it('returns a bounded 408 and closes keep-alive without acquiring a session', async () => {
    vi.useFakeTimers()
    try {
      const deps = dependencies({ bodyReadTimeoutMs: 25 })
      const { request, response, iterator } = stalledBodyConnection()
      const handled = createTurnHandler(deps)(
        request as unknown as IncomingMessage,
        response as unknown as ServerResponse,
      )

      await vi.advanceTimersByTimeAsync(25)
      await handled

      expect(response.writeHead).toHaveBeenCalledWith(408, expect.objectContaining({ connection: 'close' }))
      expect(JSON.parse(Buffer.from(response.end.mock.calls[0]?.[0] ?? []).toString('utf8'))).toEqual({
        code: 'REQUEST_TIMEOUT', message: 'request body read deadline exceeded',
      })
      expect(response.shouldKeepAlive).toBe(false)
      expect(request.iterator).toHaveBeenCalledWith({ destroyOnReturn: false })
      expect(request.destroy).not.toHaveBeenCalled()
      expect(iterator.return).toHaveBeenCalledOnce()
      expect(deps.pool.acquire).not.toHaveBeenCalled()
      expect(deps.coordinator.run).not.toHaveBeenCalled()
      expect(deps.reportUnexpected).not.toHaveBeenCalled()
      expect(request.listenerCount('aborted')).toBe(0)
      expect(response.listenerCount('close')).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['request', 'response'] as const)('stops a stalled body when the %s disconnects without replying', async (closed) => {
    vi.useFakeTimers()
    try {
      const deps = dependencies({ bodyReadTimeoutMs: 25 })
      const { request, response, iterator } = stalledBodyConnection()
      const handled = createTurnHandler(deps)(
        request as unknown as IncomingMessage,
        response as unknown as ServerResponse,
      )
      await vi.advanceTimersByTimeAsync(0)
      expect(iterator.next).toHaveBeenCalledOnce()

      if (closed === 'request') {
        request.aborted = true
        request.emit('aborted')
      } else {
        response.destroyed = true
        response.emit('close')
      }
      await handled

      expect(response.writeHead).not.toHaveBeenCalled()
      expect(response.end).not.toHaveBeenCalled()
      expect(iterator.return).toHaveBeenCalledOnce()
      expect(deps.pool.acquire).not.toHaveBeenCalled()
      expect(deps.coordinator.run).not.toHaveBeenCalled()
      expect(deps.reportUnexpected).not.toHaveBeenCalled()
      expect(request.listenerCount('aborted')).toBe(0)
      expect(response.listenerCount('close')).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('closes unread input after an unexpected read failure without exposing its cause', async () => {
    const deps = dependencies()
    const { request, response, iterator } = stalledBodyConnection()
    const failure = new Error('private transport details')
    iterator.next.mockRejectedValueOnce(failure)

    await createTurnHandler(deps)(
      request as unknown as IncomingMessage,
      response as unknown as ServerResponse,
    )

    expect(response.writeHead).toHaveBeenCalledWith(500, expect.objectContaining({ connection: 'close' }))
    expect(JSON.parse(Buffer.from(response.end.mock.calls[0]?.[0] ?? []).toString('utf8'))).toEqual({
      code: 'INTERNAL_ERROR', message: 'request body could not be read',
    })
    expect(response.shouldKeepAlive).toBe(false)
    expect(request.destroy).not.toHaveBeenCalled()
    expect(iterator.return).toHaveBeenCalledOnce()
    expect(deps.pool.acquire).not.toHaveBeenCalled()
    expect(deps.coordinator.run).not.toHaveBeenCalled()
    expect(deps.reportUnexpected).toHaveBeenCalledWith(undefined, failure)
  })

  it('does no authentication or session work for an already closed connection', async () => {
    const deps = dependencies()
    const request = Object.assign(new EventEmitter(), {
      aborted: true,
      headers: {},
      method: 'POST',
    })
    const response = Object.assign(new EventEmitter(), {
      destroyed: true,
      writableEnded: false,
    })

    await createTurnHandler(deps)(
      request as IncomingMessage,
      response as ServerResponse,
    )

    expect(deps.resolveToken).not.toHaveBeenCalled()
    expect(deps.pool.acquire).not.toHaveBeenCalled()
    expect(deps.coordinator.run).not.toHaveBeenCalled()
  })

  it('streams the stable public SSE event set', async () => {
    const deps = dependencies()
    const server = await start(deps)
    const response = await turnRequest(server.origin)

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('no-cache')
    expect(response.headers.get('x-accel-buffering')).toBe('no')
    expect(await response.text()).toBe([
      'event: turn.accepted',
      `data: ${JSON.stringify({ requestId: 'req-1', sessionId: VALID_REQUEST.sessionId, turnId: 1 })}`,
      '',
      'event: assistant.delta',
      `data: ${JSON.stringify({ text: 'Hello' })}`,
      '',
      'event: turn.completed',
      `data: ${JSON.stringify({ reason: 'completed' })}`,
      '',
      '',
    ].join('\n'))
    expect(deps.pool.acquire).toHaveBeenCalledWith(
      VALID_REQUEST.sessionId,
      VALID_REQUEST,
    )
    expect(deps.coordinator.run).toHaveBeenCalledWith(
      expect.anything(),
      VALID_REQUEST,
      expect.anything(),
      expect.any(AbortSignal),
      { userMetadata: VALID_REQUEST.metadata },
    )
  })

  it('requires and forwards the current turn delegated ACX authorization when configured', async () => {
    const deps = dependencies({
      requiresBackendAccess: vi.fn(() => true),
    })
    const server = await start(deps)

    const missing = await turnRequest(server.origin)
    expect(missing.status).toBe(401)
    await expect(missing.json()).resolves.toEqual({
      code: 'CONTROL_PLANE_UNAUTHORIZED',
      message: 'valid delegated ACX authorization is required',
      requestId: 'req-1',
    })
    expect(deps.pool.acquire).not.toHaveBeenCalled()

    const malformed = await turnRequest(server.origin, {
      headers: { 'x-acx-delegated-authorization': 'Bearer token,second' },
    })
    expect(malformed.status).toBe(401)
    await expect(malformed.json()).resolves.toEqual({
      code: 'CONTROL_PLANE_UNAUTHORIZED',
      message: 'valid delegated ACX authorization is required',
      requestId: 'req-1',
    })
    expect(deps.pool.acquire).not.toHaveBeenCalled()

    const authorization = 'Bearer delegated.jwt.for-this-turn'
    const accepted = await turnRequest(server.origin, {
      headers: { 'x-acx-delegated-authorization': authorization },
    })
    expect(accepted.status).toBe(200)
    expect(deps.pool.acquire).toHaveBeenCalledWith(
      VALID_REQUEST.sessionId,
      VALID_REQUEST,
    )
    expect(deps.coordinator.run).toHaveBeenCalledWith(
      expect.anything(),
      VALID_REQUEST,
      expect.anything(),
      expect.any(AbortSignal),
      {
        userMetadata: VALID_REQUEST.metadata,
        access: { authorization },
      },
    )
  })

  it('rejects method and authentication before parsing the body', async () => {
    const deps = dependencies()
    const server = await start(deps)

    const wrongMethod = await fetch(`${server.origin}/v1/agent/turns`, { method: 'GET' })
    expect(wrongMethod.status).toBe(405)
    expect(wrongMethod.headers.get('allow')).toBe('POST')

    const unauthorized = await fetch(`${server.origin}/v1/agent/turns`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-json',
    })
    expect(unauthorized.status).toBe(401)
    expect(await unauthorized.json()).toEqual({ code: 'UNAUTHORIZED', message: 'unauthorized' })
    expect(deps.pool.acquire).not.toHaveBeenCalled()
  })

  it('returns stable pre-stream protocol errors', async () => {
    const server = await start(dependencies())

    const unacceptable = await turnRequest(server.origin, {
      headers: { accept: 'application/json' },
    })
    expect(unacceptable.status).toBe(406)
    await expect(unacceptable.json()).resolves.toMatchObject({ code: 'NOT_ACCEPTABLE' })

    const unsupported = await turnRequest(server.origin, {
      headers: { 'content-type': 'text/plain' },
    })
    expect(unsupported.status).toBe(415)
    await expect(unsupported.json()).resolves.toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE' })

    const malformed = await turnRequest(server.origin, { body: '{' })
    expect(malformed.status).toBe(400)
    await expect(malformed.json()).resolves.toMatchObject({ code: 'INVALID_REQUEST' })

    const invalidSchema = await turnRequest(server.origin, {
      body: JSON.stringify({ ...VALID_REQUEST, sessionId: 'not/a/session' }),
    })
    expect(invalidSchema.status).toBe(400)
    await expect(invalidSchema.json()).resolves.toEqual({
      code: 'INVALID_REQUEST',
      message: 'request body failed validation',
    })
  })

  it('rejects a concurrent turn before opening SSE', async () => {
    const server = await start(dependencies({
      pool: { acquire: vi.fn(() => undefined) },
    }))
    const response = await turnRequest(server.origin)

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      code: 'SESSION_BUSY',
      message: 'session already has an active turn',
      requestId: 'req-1',
    })
  })

  it('rejects a live session bound to another ACX identity before opening SSE', async () => {
    const deps = dependencies({
      pool: {
        acquire: vi.fn(() => {
          throw new SessionBindingMismatchError(VALID_REQUEST.sessionId)
        }),
      },
    })
    const server = await start(deps)
    const response = await turnRequest(server.origin)

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      code: 'SESSION_BINDING_MISMATCH',
      message: 'session is bound to a different ACX identity',
      requestId: 'req-1',
    })
    expect(deps.coordinator.run).not.toHaveBeenCalled()
    expect(deps.reportUnexpected).not.toHaveBeenCalled()
  })

  it.each([
    {
      error: new SessionBindingMismatchError(VALID_REQUEST.sessionId),
      code: 'SESSION_BINDING_MISMATCH',
      message: 'session is bound to a different ACX identity',
    },
    {
      error: new SessionBindingUnverifiedError(VALID_REQUEST.sessionId),
      code: 'SESSION_BINDING_UNVERIFIED',
      message: 'persisted session has no verified ACX identity',
    },
    {
      error: new SessionAgentBusyError(VALID_REQUEST.sessionId),
      code: 'SESSION_BUSY',
      message: 'session already has an active turn',
    },
  ])('rejects an Agent acquisition failure ($code) before opening SSE', async ({
    error,
    code,
    message,
  }) => {
    const release = vi.fn()
    const deps = dependencies({
      pool: {
        acquire: vi.fn(() => ({
          agent: vi.fn(async () => { throw error }),
          release,
        })),
      },
    })
    const server = await start(deps)
    const response = await turnRequest(server.origin)

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      code,
      message,
      requestId: 'req-1',
    })
    expect(deps.coordinator.run).not.toHaveBeenCalled()
    expect(deps.reportUnexpected).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledOnce()
  })

  it('re-resolves the bearer token for each request', async () => {
    let token = TOKEN
    const deps = dependencies({ resolveToken: vi.fn(async () => token) })
    const server = await start(deps)

    expect((await turnRequest(server.origin)).status).toBe(200)
    token = 'rotated-acx-token-that-is-also-32-bytes'
    expect((await turnRequest(server.origin)).status).toBe(401)
    expect(deps.resolveToken).toHaveBeenCalledTimes(2)
  })

  it('returns a sanitized error when credential resolution fails', async () => {
    const deps = dependencies({
      resolveToken: vi.fn(async () => {
        throw new Error('secret backend details')
      }),
    })
    const server = await start(deps)

    const response = await turnRequest(server.origin)

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'request could not be authenticated',
    })
    expect(deps.reportUnexpected).toHaveBeenCalledWith(undefined, expect.any(Error))
    expect(deps.pool.acquire).not.toHaveBeenCalled()
  })

  it('reports a broken resolver token as a server error', async () => {
    const deps = dependencies({ resolveToken: vi.fn(async () => 'too-short') })
    const server = await start(deps)

    const response = await turnRequest(server.origin)

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'request could not be authenticated',
    })
    expect(deps.reportUnexpected).toHaveBeenCalledWith(undefined, expect.any(Error))
    expect(deps.pool.acquire).not.toHaveBeenCalled()
  })

  it('does not append a second terminal event after a coordinator failure', async () => {
    const deps = dependencies({
      coordinator: {
        run: vi.fn(async (_handle, _request, writer) => {
          await writer.send({ event: 'turn.completed', data: { reason: 'completed' } })
          throw new Error('failure after terminal')
        }),
      },
    })
    const server = await start(deps)

    const response = await turnRequest(server.origin)
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body.match(/^event: turn\.completed$/gmu)).toHaveLength(1)
    expect(body).not.toContain('event: turn.failed')
    expect(deps.reportUnexpected).toHaveBeenCalledWith('req-1', expect.any(Error))
  })

  it('aborts the active turn when the client closes the response', async () => {
    const aborted = Promise.withResolvers<void>()
    const deps = dependencies({
      coordinator: {
        run: vi.fn(async (_handle, _request, _writer, signal) => {
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => {
              aborted.resolve()
              resolve()
            }, { once: true })
          })
        }),
      },
    })
    const server = await start(deps)

    await new Promise<void>((resolve, reject) => {
      const request = httpRequest(`${server.origin}/v1/agent/turns`, {
        method: 'POST',
        headers: {
          accept: 'text/event-stream',
          authorization: `Bearer ${TOKEN}`,
          'content-type': 'application/json',
        },
      })
      request.once('error', reject)
      request.once('response', response => {
        response.destroy()
        resolve()
      })
      request.end(JSON.stringify(VALID_REQUEST))
    })

    await aborted.promise
    expect(deps.coordinator.run).toHaveBeenCalledTimes(1)
  })
})
