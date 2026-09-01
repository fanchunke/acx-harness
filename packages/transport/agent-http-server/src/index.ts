/**
 * Authenticated HTTP/SSE transport for one persistent DeepSeek Harness agent turn.
 * @module @acx/dsh-agent-http-server
 */

import { Buffer } from 'node:buffer'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAbsolute } from 'node:path'
import type {} from '@acx/dsh-agent-runtime'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import z from '@deepseek-ai/schemastery'
import {
  authorizeBearerRequest,
  BearerAuthError,
  MINIMUM_BEARER_TOKEN_UTF8_BYTES,
} from './auth.js'
import { JsonBodyError, readJsonRequestBody } from './body.js'
import {
  parseTurnRequest,
  ProtocolValidationError,
  type TurnRequest,
} from './protocol.js'
import { SessionPool, type SessionLease } from './session-pool.js'
import { createSafeSseWriter } from './sse.js'
import {
  TurnCoordinator,
  type SseWriter,
  type TurnStreamEvent,
} from './turn-coordinator.js'

export {
  BearerAuthError,
  JsonBodyError,
  ProtocolValidationError,
  SessionPool,
  TurnCoordinator,
  authorizeBearerRequest,
  createSafeSseWriter,
  parseTurnRequest,
  readJsonRequestBody,
}
export type { SessionLease, TurnRequest, TurnStreamEvent }

/** Stable Cordis plugin identity. */
export const name = 'acx-agent-http-server'

/** DSH services required by the transport. */
export const inject = [
  'acxAgentRuntime',
  'agentDefaultModel',
  'agents',
  'credentials',
  'sessionPersistence',
  'sessions',
  'webServer',
]

/** Default credential reference resolved for every request. */
export const DEFAULT_CREDENTIAL_REF = 'ACX_AGENT_HTTP_TOKEN'

/** Default maximum JSON request-body size. */
export const DEFAULT_MAX_BODY_BYTES = 65_536

const HEALTH_PATH = '/healthz'
const TURNS_PATH = '/v1/agent/turns'

/** HTTP server plugin configuration. */
export interface Config {
  /** Credential reference containing the shared Bearer token. */
  credentialRef?: string
  /** Absolute working directory recorded on newly created sessions. */
  cwd: string
  /** Maximum accepted JSON body size in bytes. */
  maxBodyBytes?: number
}

/** Schemastery validation for profile configuration. */
export const Config: z<Config> = z.object({
  credentialRef: z.string().default(DEFAULT_CREDENTIAL_REF),
  cwd: z.string().required(),
  maxBodyBytes: z.natural().min(1).default(DEFAULT_MAX_BODY_BYTES),
})

/** Stable JSON error response body. */
export interface HttpErrorBody {
  code: string
  message: string
  requestId?: string
}

/** Dependencies consumed by the standalone turn-route handler. */
export interface TurnHandlerDependencies {
  readonly pool: Pick<SessionPool, 'acquire'>
  readonly coordinator: Pick<TurnCoordinator, 'run'>
  readonly maxBodyBytes: number
  readonly resolveToken: () => Promise<string | undefined>
  readonly reportUnexpected: (requestId: string | undefined, error: unknown) => void
}

/**
 * Write one bounded JSON error without exposing an internal error cause.
 * @param response - Node HTTP response that has not started.
 * @param status - HTTP status code.
 * @param body - Stable public error fields.
 * @param headers - Additional protocol headers such as Allow.
 */
export function writeHttpError(
  response: ServerResponse,
  status: number,
  body: HttpErrorBody,
  headers: Record<string, string> = {},
): void {
  const encoded = Buffer.from(JSON.stringify(body), 'utf8')
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(encoded.byteLength),
    'cache-control': 'no-store',
    ...headers,
  })
  response.end(encoded)
}

/**
 * Mount the health and turn routes after credentials and persistence are ready.
 * @param ctx - Cordis context carrying the injected DSH services.
 * @param config - Validated transport configuration.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const resolved = resolveConfig(config)
  const tokenRef = credentialRef(resolved.credentialRef)
  const startupCredential = await ctx.credentials.resolve(tokenRef)
  assertConfiguredToken(startupCredential?.value)

  // This read forces the persistence provider to initialize before readiness.
  await ctx.sessionPersistence.list()

  const pool = new SessionPool({
    agents: ctx.agents,
    agentDefaultModel: ctx.agentDefaultModel,
  }, resolved.cwd, {
    setup: ({ sessionId, signal }) => ctx.acxAgentRuntime.createSetup({
      sessionId,
      signal,
      surface: 'http',
    }),
  })
  const coordinator = new TurnCoordinator(ctx)
  const turnHandler = createTurnHandler({
    pool,
    coordinator,
    maxBodyBytes: resolved.maxBodyBytes,
    resolveToken: async () => (await ctx.credentials.resolve(tokenRef))?.value,
    reportUnexpected: (requestId, error) => {
      const errorType = error instanceof Error ? error.name : typeof error
      const correlation = requestId === undefined ? '' : ` requestId=${requestId}`
      ctx.logger.warn(`acx-agent-http-server:${correlation} failed (${errorType})`)
    },
  })

  await ctx.effect(async () => {
    let accepting = true
    const unregisterHealth = ctx.webServer.register({
      kind: 'exact',
      path: HEALTH_PATH,
      handler(request, response) {
        if (request.method !== 'GET') {
          writeHttpError(response, 405, {
            code: 'METHOD_NOT_ALLOWED',
            message: 'method not allowed',
          }, { allow: 'GET' })
          return
        }
        const body = Buffer.from(JSON.stringify({ status: 'ok' }), 'utf8')
        response.writeHead(accepting ? 200 : 503, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(body.byteLength),
          'cache-control': 'no-store',
        })
        response.end(body)
      },
    })

    let unregisterTurns: (() => void) | undefined
    try {
      unregisterTurns = ctx.webServer.register({
        kind: 'exact',
        path: TURNS_PATH,
        handler(request, response) {
          if (!accepting) {
            writeHttpError(response, 503, {
              code: 'SERVICE_UNAVAILABLE',
              message: 'service unavailable',
            })
            return
          }
          return turnHandler(request, response)
        },
      })
    } catch (error: unknown) {
      unregisterHealth()
      throw error
    }

    return async () => {
      accepting = false
      unregisterTurns?.()
      unregisterHealth()
      await coordinator.dispose()
      await pool.dispose()
    }
  }, 'acx-agent-http-server: HTTP routes')
}

function resolveConfig(config: Config): Required<Config> {
  if (!isAbsolute(config.cwd)) {
    throw new TypeError('acx-agent-http-server: cwd must be an absolute path')
  }
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new TypeError('acx-agent-http-server: maxBodyBytes must be a positive safe integer')
  }
  return {
    credentialRef: config.credentialRef ?? DEFAULT_CREDENTIAL_REF,
    cwd: config.cwd,
    maxBodyBytes,
  }
}

function assertConfiguredToken(token: string | undefined): asserts token is string {
  if (typeof token !== 'string'
    || Buffer.byteLength(token, 'utf8') < MINIMUM_BEARER_TOKEN_UTF8_BYTES) {
    throw new Error(
      `acx-agent-http-server: credential must resolve to at least ${MINIMUM_BEARER_TOKEN_UTF8_BYTES} UTF-8 bytes`,
    )
  }
}

/**
 * Create the authenticated turn-route handler.
 * @param dependencies - Session ownership, turn driver, limits, and credential lookup.
 * @returns A Node HTTP route handler.
 */
export function createTurnHandler(dependencies: TurnHandlerDependencies) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (request.method !== 'POST') {
      writeHttpError(response, 405, {
        code: 'METHOD_NOT_ALLOWED',
        message: 'method not allowed',
      }, { allow: 'POST' })
      return
    }

    try {
      await authorizeBearerRequest(request, dependencies.resolveToken)
    } catch (error: unknown) {
      if (error instanceof BearerAuthError && error.status === 401) {
        writeHttpError(response, 401, {
          code: 'UNAUTHORIZED',
          message: 'unauthorized',
        }, { 'www-authenticate': 'Bearer' })
        return
      }
      dependencies.reportUnexpected(undefined, error)
      writeHttpError(response, 500, {
        code: 'INTERNAL_ERROR',
        message: 'request could not be authenticated',
      })
      return
    }

    if (!acceptsEventStream(request.headers.accept)) {
      writeHttpError(response, 406, {
        code: 'NOT_ACCEPTABLE',
        message: 'accept must permit text/event-stream',
      })
      return
    }

    let parsed: TurnRequest
    try {
      const body = await readJsonRequestBody(request, { maxBytes: dependencies.maxBodyBytes })
      parsed = parseTurnRequest(body)
    } catch (error: unknown) {
      if (error instanceof JsonBodyError) {
        writeHttpError(response, error.status, publicBodyError(error))
        return
      }
      if (error instanceof ProtocolValidationError) {
        writeHttpError(response, 400, {
          code: 'INVALID_REQUEST',
          message: 'request body failed validation',
        })
        return
      }
      dependencies.reportUnexpected(undefined, error)
      if (!response.destroyed && !response.headersSent) {
        writeHttpError(response, 500, {
          code: 'INTERNAL_ERROR',
          message: 'request body could not be read',
        })
      }
      return
    }

    const lease = dependencies.pool.acquire(parsed.sessionId)
    if (lease === undefined) {
      writeHttpError(response, 409, {
        code: 'SESSION_BUSY',
        message: 'session already has an active turn',
        requestId: parsed.requestId,
      })
      return
    }

    await runLeasedTurn(dependencies, lease, parsed, response)
  }
}

async function runLeasedTurn(
  dependencies: TurnHandlerDependencies,
  lease: SessionLease,
  request: TurnRequest,
  response: ServerResponse,
): Promise<void> {
  const abort = new AbortController()
  let writer: CoordinatorResponseWriter | undefined
  const onClose = () => {
    if (!response.writableEnded) abort.abort(new Error('HTTP response closed'))
  }
  response.once('close', onClose)

  try {
    const handle = await lease.agent(abort.signal)
    if (abort.signal.aborted || response.destroyed) return

    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    response.flushHeaders()

    writer = coordinatorWriter(response)
    await dependencies.coordinator.run(
      handle,
      request,
      writer,
      abort.signal,
    )
  } catch (error: unknown) {
    if (abort.signal.aborted || response.destroyed) return
    dependencies.reportUnexpected(request.requestId, error)
    if (!response.headersSent) {
      writeHttpError(response, 500, {
        code: 'INTERNAL_ERROR',
        message: 'turn could not be started',
        requestId: request.requestId,
      })
      return
    }
    if (!response.writableEnded) {
      try {
        if (writer === undefined) {
          throw new Error('SSE writer was not initialized')
        }
        if (!writer.terminalQueued) {
          await writer.send({
            event: 'turn.failed',
            data: {
              code: 'INTERNAL_ERROR',
              message: 'turn failed unexpectedly',
              retryable: false,
            },
          })
        }
        await writer.end()
      } catch {
        response.destroy()
      }
    }
  } finally {
    response.off('close', onClose)
    lease.release()
  }
}

interface CoordinatorResponseWriter extends SseWriter {
  /** Whether a terminal frame has been accepted for serialization. */
  readonly terminalQueued: boolean
}

function coordinatorWriter(response: ServerResponse): CoordinatorResponseWriter {
  const sse = createSafeSseWriter(response)
  let tail = Promise.resolve()
  let ended = false
  let terminalQueued = false

  return {
    get terminalQueued() {
      return terminalQueued
    },
    send(frame: TurnStreamEvent): Promise<void> {
      if (ended) return Promise.reject(new Error('SSE response has ended'))
      if (terminalQueued) return Promise.reject(new Error('SSE terminal event has already been queued'))
      if (frame.event === 'turn.completed' || frame.event === 'turn.failed') {
        terminalQueued = true
      }
      tail = tail.then(async () => {
        await sse.write(frame.event, frame.data)
      })
      return tail
    },
    drain(): Promise<void> {
      return tail
    },
    async end(): Promise<void> {
      if (ended) return
      ended = true
      await tail
      if (!response.writableEnded && !response.destroyed) response.end()
    },
  }
}

function acceptsEventStream(value: string | undefined): boolean {
  if (value === undefined || value.trim() === '') return true
  return value.split(',').some((part) => {
    const [mediaRange, ...parameters] = part.split(';')
    const type = mediaRange?.trim().toLowerCase()
    if (type !== 'text/event-stream' && type !== '*/*') return false
    const quality = parameters
      .map(parameter => parameter.trim().toLowerCase())
      .find(parameter => parameter.startsWith('q='))
    return quality === undefined || Number(quality.slice(2)) > 0
  })
}

function publicBodyError(error: JsonBodyError): HttpErrorBody {
  if (error.status === 413) {
    return { code: 'PAYLOAD_TOO_LARGE', message: 'request body is too large' }
  }
  if (error.status === 415) {
    return { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'content-type must be application/json with UTF-8' }
  }
  return { code: 'INVALID_REQUEST', message: 'request body is malformed' }
}
