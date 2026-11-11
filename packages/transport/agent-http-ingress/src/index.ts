/**
 * Authenticated HTTP/SSE transport for one persistent DeepSeek Harness agent turn.
 * @module @acx/dsh-agent-http-ingress
 */

import { Buffer } from 'node:buffer'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAbsolute } from 'node:path'
import type { AcxBackendAccess } from '@acx/dsh-agent-runtime'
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
import {
  FileSessionBindingStore,
  SessionBindingStoreCorruptError,
  SessionBindingStoreMismatchError,
  type SessionBindingStore,
} from './binding-store.js'
import { DEFAULT_BODY_READ_TIMEOUT_MS, JsonBodyError, readJsonRequestBody } from './body.js'
import {
  MAX_TURN_METADATA_ENTRIES,
  MAX_TURN_METADATA_KEY_BYTES,
  MAX_TURN_METADATA_VALUE_BYTES,
  parseTurnRequest,
  ProtocolValidationError,
  type AcxTurnBinding,
  type AcxTurnMetadata,
  type TurnRequest,
} from './protocol.js'
import {
  SessionAgentBusyError,
  SessionBindingMismatchError,
  SessionBindingUnverifiedError,
  SessionPool,
  type SessionLease,
} from './session-pool.js'
import { createSafeSseWriter } from './sse.js'
import {
  TurnCoordinator,
  type SseWriter,
  type ToolProgress,
  type TurnFailureSnapshot,
  type TurnStreamEvent,
} from './turn-coordinator.js'

export {
  BearerAuthError,
  JsonBodyError,
  ProtocolValidationError,
  FileSessionBindingStore,
  SessionBindingStoreCorruptError,
  SessionBindingMismatchError,
  SessionAgentBusyError,
  SessionBindingStoreMismatchError,
  SessionBindingUnverifiedError,
  SessionPool,
  TurnCoordinator,
  MAX_TURN_METADATA_ENTRIES,
  MAX_TURN_METADATA_KEY_BYTES,
  MAX_TURN_METADATA_VALUE_BYTES,
  authorizeBearerRequest,
  createSafeSseWriter,
  parseTurnRequest,
  readJsonRequestBody,
}
export type {
  AcxTurnBinding,
  AcxTurnMetadata,
  SessionBindingStore,
  SessionLease,
  TurnRequest,
  ToolProgress,
  TurnFailureSnapshot,
  TurnStreamEvent,
}

/** Stable Cordis plugin identity. */
export const name = 'acx-agent-http-ingress'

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

/** Header carrying the current turn's delegated ACX Bearer JWT. */
export const ACX_DELEGATED_AUTHORIZATION_HEADER = 'x-acx-delegated-authorization'

/** Maximum accepted delegated Authorization header length. */
export const MAX_ACX_DELEGATED_AUTHORIZATION_BYTES = 8_192

const HEALTH_PATH = '/healthz'
const TURNS_PATH = '/v1/agent/turns'

/** HTTP ingress plugin configuration. */
export interface Config {
  /** Absolute private directory containing durable ACX session identity claims. */
  bindingDirectory: string
  /** Credential reference containing the shared Bearer token. */
  credentialRef?: string
  /** Absolute working directory recorded on newly created sessions. */
  cwd: string
  /** Maximum accepted JSON body size in bytes. */
  maxBodyBytes?: number
  /** Absolute deadline for receiving the JSON body, before acquiring a session. */
  bodyReadTimeoutMs?: number
  /** Cooperative whole-turn deadline. */
  turnTimeoutMs?: number
  /** Interval for SSE comment heartbeats; zero disables them. */
  heartbeatIntervalMs?: number
  /** Maximum time this ingress waits for shutdown, including persistence. */
  shutdownTimeoutMs?: number
  /** Maximum number of cached Agents; active Agents are never evicted. */
  maxCachedSessions?: number
  /** Idle time before a flushed Agent can be evicted. */
  idleTimeoutMs?: number
}

/** Schemastery validation for profile configuration. */
export const Config: z<Config> = z.object({
  bindingDirectory: z.string().required(),
  credentialRef: z.string().default(DEFAULT_CREDENTIAL_REF),
  cwd: z.string().required(),
  maxBodyBytes: z.natural().min(1).default(DEFAULT_MAX_BODY_BYTES),
  bodyReadTimeoutMs: z.natural().min(1).max(2_147_483_647).default(DEFAULT_BODY_READ_TIMEOUT_MS),
  turnTimeoutMs: z.natural().min(1).max(2_147_483_647).default(120_000),
  heartbeatIntervalMs: z.natural().max(2_147_483_647).default(15_000),
  shutdownTimeoutMs: z.natural().min(1).max(2_147_483_647).default(30_000),
  maxCachedSessions: z.natural().min(1).default(100),
  idleTimeoutMs: z.natural().min(1).max(2_147_483_647).default(900_000),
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
  readonly bodyReadTimeoutMs?: number
  /** Stops admitted HTTP requests when their ingress is shutting down. */
  readonly shutdownSignal?: AbortSignal
  readonly resolveToken: () => Promise<string | undefined>
  readonly requiresBackendAccess: () => boolean
  readonly reportUnexpected: (requestId: string | undefined, error: unknown) => void
}

/** Invalid or missing delegated authorization needed by the ACX backend. */
export class DelegatedAuthorizationError extends Error {
  /** Create a sanitized authorization error. */
  public constructor() {
    super('valid delegated ACX authorization is required')
    this.name = 'DelegatedAuthorizationError'
  }
}

/** Ingress cleanup is still pending; this does not certify persistence. */
export class IngressShutdownTimeoutError extends Error {
  public constructor() {
    super('ACX ingress shutdown timed out; cleanup is incomplete')
    this.name = 'IngressShutdownTimeoutError'
  }
}

/**
 * Read an ephemeral delegated Bearer value without logging or persisting it.
 * @param request - Authenticated turn request carrying optional ACX authorization.
 * @param required - Whether the mounted ACX backend requires the value.
 * @returns Frozen per-turn access or `undefined` for standalone mode.
 */
export function readBackendAccess(
  request: IncomingMessage,
  required: boolean,
): AcxBackendAccess | undefined {
  const header = request.headers[ACX_DELEGATED_AUTHORIZATION_HEADER]
  if (header === undefined) {
    if (required) throw new DelegatedAuthorizationError()
    return undefined
  }
  if (
    Array.isArray(header)
    || Buffer.byteLength(header, 'utf8') > MAX_ACX_DELEGATED_AUTHORIZATION_BYTES
    || !/^Bearer [^,\s]+$/u.test(header)
  ) {
    throw new DelegatedAuthorizationError()
  }
  return Object.freeze({ authorization: header })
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
  const bindingStore = new FileSessionBindingStore(resolved.bindingDirectory)
  await bindingStore.initialize()

  const pool = new SessionPool({
    agents: ctx.agents,
    agentDefaultModel: ctx.agentDefaultModel,
    sessionPersistence: ctx.sessionPersistence,
    sessions: ctx.sessions,
  }, resolved.cwd, {
    bindingStore,
    maxCachedSessions: resolved.maxCachedSessions,
    idleTimeoutMs: resolved.idleTimeoutMs,
    setup: ({ sessionId, binding, signal }) => ctx.acxAgentRuntime.createSetup({
      binding,
      sessionId,
      signal,
      surface: 'http',
    }),
  })
  const coordinator = new TurnCoordinator(ctx, {
    turnTimeoutMs: resolved.turnTimeoutMs,
    heartbeatIntervalMs: resolved.heartbeatIntervalMs,
  })
  const shutdown = new AbortController()
  const requests = new Set<Promise<void>>()
  const turnHandler = createTurnHandler({
    pool,
    coordinator,
    maxBodyBytes: resolved.maxBodyBytes,
    bodyReadTimeoutMs: resolved.bodyReadTimeoutMs,
    shutdownSignal: shutdown.signal,
    resolveToken: async () => (await ctx.credentials.resolve(tokenRef))?.value,
    requiresBackendAccess: () => ctx.acxAgentRuntime.hasBackend,
    reportUnexpected: (requestId, error) => {
      const errorType = error instanceof Error ? error.name : typeof error
      const correlation = requestId === undefined ? '' : ` requestId=${requestId}`
      ctx.logger.warn(`acx-agent-http-ingress:${correlation} failed (${errorType})`)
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
          const handling = turnHandler(request, response)
          requests.add(handling)
          void handling.then(
            () => { requests.delete(handling) },
            () => { requests.delete(handling) },
          )
          return handling
        },
      })
    } catch (error: unknown) {
      unregisterHealth()
      throw error
    }

    let closing: Promise<void> | undefined
    return () => {
      if (closing !== undefined) return closing
      accepting = false
      unregisterTurns?.()
      unregisterHealth()
      pool.stopAccepting()
      // Establish Agent idle/flush barriers before HTTP cancellation can start
      // a detached close. Never detach a handle ahead of those barriers.
      const turnCleanup = coordinator.dispose()
      shutdown.abort(new Error('HTTP ingress is shutting down'))
      const cleanup = Promise.all([
        turnCleanup.then(() => pool.dispose()),
        ...requests,
      ]).then(() => {})
      closing = waitForIngressShutdown(cleanup, resolved.shutdownTimeoutMs)
        .catch((error: unknown) => {
          ctx.logger.warn(error instanceof IngressShutdownTimeoutError
            ? 'acx-agent-http-ingress: shutdown timed out; cleanup is incomplete'
            : 'acx-agent-http-ingress: shutdown failed; cleanup is incomplete')
          throw error
        })
      return closing
    }
  }, 'acx-agent-http-ingress: HTTP routes')
}

function resolveConfig(config: Config): Required<Config> {
  if (!isAbsolute(config.bindingDirectory)) {
    throw new TypeError('acx-agent-http-ingress: bindingDirectory must be an absolute path')
  }
  if (!isAbsolute(config.cwd)) {
    throw new TypeError('acx-agent-http-ingress: cwd must be an absolute path')
  }
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new TypeError('acx-agent-http-ingress: maxBodyBytes must be a positive safe integer')
  }
  const bodyReadTimeoutMs = config.bodyReadTimeoutMs ?? DEFAULT_BODY_READ_TIMEOUT_MS
  const turnTimeoutMs = config.turnTimeoutMs ?? 120_000
  const heartbeatIntervalMs = config.heartbeatIntervalMs ?? 15_000
  const shutdownTimeoutMs = config.shutdownTimeoutMs ?? 30_000
  const idleTimeoutMs = config.idleTimeoutMs ?? 900_000
  const maxCachedSessions = config.maxCachedSessions ?? 100
  for (const [field, value] of Object.entries({ bodyReadTimeoutMs, turnTimeoutMs, shutdownTimeoutMs, idleTimeoutMs, maxCachedSessions })) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
      throw new TypeError(`acx-agent-http-ingress: ${field} must be a positive timer-safe integer`)
    }
  }
  if (!Number.isSafeInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 0 || heartbeatIntervalMs > 2_147_483_647) {
    throw new TypeError('acx-agent-http-ingress: heartbeatIntervalMs must be zero or a positive timer-safe integer')
  }
  return {
    bodyReadTimeoutMs,
    turnTimeoutMs,
    heartbeatIntervalMs,
    shutdownTimeoutMs,
    idleTimeoutMs,
    maxCachedSessions,
    bindingDirectory: config.bindingDirectory,
    credentialRef: config.credentialRef ?? DEFAULT_CREDENTIAL_REF,
    cwd: config.cwd,
    maxBodyBytes,
  }
}

async function waitForIngressShutdown(cleanup: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    // Racing only bounds this caller's wait. The original cleanup keeps its
    // ownership and rejection observer until the actual barriers settle.
    await Promise.race([
      cleanup,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new IngressShutdownTimeoutError()), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function assertConfiguredToken(token: string | undefined): asserts token is string {
  if (typeof token !== 'string'
    || Buffer.byteLength(token, 'utf8') < MINIMUM_BEARER_TOKEN_UTF8_BYTES) {
    throw new Error(
      `acx-agent-http-ingress: credential must resolve to at least ${MINIMUM_BEARER_TOKEN_UTF8_BYTES} UTF-8 bytes`,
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
    const abort = new AbortController()
    const abortConnection = () => {
      if (!abort.signal.aborted) abort.abort(new Error('HTTP connection closed'))
    }
    const onResponseClose = () => {
      if (!response.writableEnded) abortConnection()
    }
    const onShutdown = () => {
      abortConnection()
      if (!response.destroyed) response.destroy()
    }
    request.once('aborted', abortConnection)
    response.once('close', onResponseClose)
    dependencies.shutdownSignal?.addEventListener('abort', onShutdown, { once: true })
    if (request.aborted || response.destroyed) abortConnection()
    if (dependencies.shutdownSignal?.aborted) onShutdown()

    try {
      await handleTurnRequest(dependencies, request, response, abort)
    } finally {
      request.off('aborted', abortConnection)
      response.off('close', onResponseClose)
      dependencies.shutdownSignal?.removeEventListener('abort', onShutdown)
    }
  }
}

async function handleTurnRequest(
  dependencies: TurnHandlerDependencies,
  request: IncomingMessage,
  response: ServerResponse,
  abort: AbortController,
): Promise<void> {
    if (abort.signal.aborted || response.destroyed) return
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
      if (abort.signal.aborted || response.destroyed) return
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
    if (abort.signal.aborted || response.destroyed) return

    if (!acceptsEventStream(request.headers.accept)) {
      writeHttpError(response, 406, {
        code: 'NOT_ACCEPTABLE',
        message: 'accept must permit text/event-stream',
      })
      return
    }

    let parsed: TurnRequest
    try {
      const body = await readJsonRequestBody({
        headers: request.headers,
        // Preserve the response socket until a body error has been written.
        [Symbol.asyncIterator]: () => request.iterator({ destroyOnReturn: false }),
      }, {
        maxBytes: dependencies.maxBodyBytes,
        timeoutMs: dependencies.bodyReadTimeoutMs ?? DEFAULT_BODY_READ_TIMEOUT_MS,
        signal: abort.signal,
      })
      parsed = parseTurnRequest(body)
    } catch (error: unknown) {
      if (abort.signal.aborted || response.destroyed) return
      if (error instanceof JsonBodyError) {
        // An incomplete body cannot be reused as the next keep-alive request.
        // Node closes the connection after flushing the error response.
        response.shouldKeepAlive = false
        writeHttpError(response, error.status, publicBodyError(error), { connection: 'close' })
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
        response.shouldKeepAlive = false
        writeHttpError(response, 500, {
          code: 'INTERNAL_ERROR',
          message: 'request body could not be read',
        }, { connection: 'close' })
      }
      return
    }
    if (abort.signal.aborted || response.destroyed) return

    let lease: SessionLease | undefined
    let backendAccess: AcxBackendAccess | undefined
    try {
      backendAccess = readBackendAccess(
        request,
        dependencies.requiresBackendAccess(),
      )
    } catch (error: unknown) {
      if (error instanceof DelegatedAuthorizationError) {
        writeHttpError(response, 401, {
          code: 'CONTROL_PLANE_UNAUTHORIZED',
          message: error.message,
          requestId: parsed.requestId,
        })
        return
      }
      dependencies.reportUnexpected(parsed.requestId, error)
      writeHttpError(response, 500, {
        code: 'INTERNAL_ERROR',
        message: 'control-plane authorization could not be read',
        requestId: parsed.requestId,
      })
      return
    }
    try {
      lease = dependencies.pool.acquire(
        parsed.sessionId,
        parsed,
      )
    } catch (error: unknown) {
      if (error instanceof SessionBindingMismatchError) {
        writeHttpError(response, 409, {
          code: 'SESSION_BINDING_MISMATCH',
          message: 'session is bound to a different ACX identity',
          requestId: parsed.requestId,
        })
        return
      }
      dependencies.reportUnexpected(parsed.requestId, error)
      writeHttpError(response, 500, {
        code: 'INTERNAL_ERROR',
        message: 'session could not be acquired',
        requestId: parsed.requestId,
      })
      return
    }
    if (lease === undefined) {
      writeHttpError(response, 409, {
        code: 'SESSION_BUSY',
        message: 'session already has an active turn',
        requestId: parsed.requestId,
      })
      return
    }

    await runLeasedTurn(
      dependencies,
      lease,
      parsed,
      response,
      backendAccess,
      abort,
    )
}

async function runLeasedTurn(
  dependencies: TurnHandlerDependencies,
  lease: SessionLease,
  request: TurnRequest,
  response: ServerResponse,
  backendAccess: AcxBackendAccess | undefined,
  abort: AbortController,
): Promise<void> {
  let writer: CoordinatorResponseWriter | undefined

  try {
    if (response.destroyed) {
      abort.abort(new Error('HTTP response already closed'))
      return
    }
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
      {
        userMetadata: request.metadata,
        ...backendAccess === undefined ? {} : { access: backendAccess },
      },
    )
  } catch (error: unknown) {
    if (abort.signal.aborted || response.destroyed) return
    if (!response.headersSent && error instanceof SessionBindingMismatchError) {
      writeHttpError(response, 409, {
        code: 'SESSION_BINDING_MISMATCH',
        message: 'session is bound to a different ACX identity',
        requestId: request.requestId,
      })
      return
    }
    if (!response.headersSent && error instanceof SessionBindingUnverifiedError) {
      writeHttpError(response, 409, {
        code: 'SESSION_BINDING_UNVERIFIED',
        message: 'persisted session has no verified ACX identity',
        requestId: request.requestId,
      })
      return
    }
    if (!response.headersSent && error instanceof SessionAgentBusyError) {
      writeHttpError(response, 409, {
        code: 'SESSION_BUSY',
        message: 'session already has an active turn',
        requestId: request.requestId,
      })
      return
    }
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
    heartbeat(): Promise<void> {
      if (ended || terminalQueued) return Promise.resolve()
      tail = tail.then(async () => {
        if (!ended && !terminalQueued) await sse.heartbeat()
      })
      return tail
    },
    abort(): void {
      ended = true
      if (!response.destroyed) response.destroy()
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
  if (error.status === 408) {
    return { code: 'REQUEST_TIMEOUT', message: 'request body read deadline exceeded' }
  }
  if (error.status === 413) {
    return { code: 'PAYLOAD_TOO_LARGE', message: 'request body is too large' }
  }
  if (error.status === 415) {
    return { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'content-type must be application/json with UTF-8' }
  }
  return { code: 'INVALID_REQUEST', message: 'request body is malformed' }
}
