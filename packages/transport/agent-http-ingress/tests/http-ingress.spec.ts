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

describe('agent HTTP turn handler', () => {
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
