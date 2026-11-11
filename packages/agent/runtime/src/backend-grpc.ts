/** Native gRPC adapter for ACX App, Persona, and knowledge services. */

import {
  credentials,
  Metadata,
  status,
  type CallOptions,
  type ChannelCredentials,
  type ClientUnaryCall,
  type ServiceError,
} from '@grpc/grpc-js'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  AppConversationMode,
  type App,
} from './generated/laiye/acx/studio/v1/app.js'
import {
  AppServiceClient,
  type GetAppRequest,
} from './generated/laiye/acx/studio/v1/app_service.js'
import type { Dataset } from './generated/laiye/acx/studio/v1/knowledge_base.js'
import {
  KnowledgeBaseServiceClient,
  type ListDatasetsRequest,
  type ListDatasetsResponse,
  type RetrieveChunksRequest,
  type RetrieveChunksResponse,
} from './generated/laiye/acx/studio/v1/knowledge_base_service.js'
import type { Persona } from './generated/laiye/acx/studio/v1/persona.js'
import {
  PersonaServiceClient,
  type GetPersonaRequest,
} from './generated/laiye/acx/studio/v1/persona_service.js'
import {
  AppId,
  KnowledgeBaseId,
  KnowledgeChunkId,
  KnowledgeDocumentId,
  KnowledgeError,
  type AcxAgentBackend,
  type AcxApp,
  type AcxAppBinding,
  type AcxBackendAccess,
  type AcxKnowledgeBase,
  type AcxPersona,
  type AcxRequiredTagGroup,
  type AcxSelectionPolicy,
  type AcxSelectionSchedule,
  type AcxTurnContext,
  type AcxTurnResolutionInput,
  type AcxWeekday,
  type KnowledgeChunk,
  type KnowledgeSearchContext,
  type KnowledgeSearchRequest,
} from './index.js'

/** Stable Cordis plugin name. */
export const name = 'acx-agent-backend-grpc'

/** Runtime service receiving the backend adapter. */
export const inject = ['acxAgentRuntime']

export const DEFAULT_TIMEOUT_MS = 5_000
export const DEFAULT_PAGE_SIZE = 100
export const DEFAULT_MAX_ITEMS = 1_000
export const DEFAULT_MAX_RECEIVE_MESSAGE_BYTES = 1_048_576
export const MAX_TIMEOUT_MS = 2_147_483_647

/** Transport security accepted by the ACX gRPC adapter. */
export type GrpcTransportSecurity = 'plaintext' | 'tls'

/** ACX backend gRPC adapter configuration. */
export interface Config {
  readonly grpcTarget: string
  readonly transportSecurity?: GrpcTransportSecurity
  readonly timeoutMs?: number
  readonly pageSize?: number
  readonly maxItems?: number
  readonly maxReceiveMessageBytes?: number
}

/** Loader validation and defaults. */
export const Config: z<Config> = z.object({
  grpcTarget: z.transform(z.string().required(), (target) => {
    validateGrpcTarget(target)
    return target
  }),
  transportSecurity: z.union(['plaintext', 'tls'] as const).default('plaintext'),
  timeoutMs: z.natural().min(1).max(MAX_TIMEOUT_MS).default(DEFAULT_TIMEOUT_MS),
  pageSize: z.natural().min(1).max(100).default(DEFAULT_PAGE_SIZE),
  maxItems: z.natural().min(1).default(DEFAULT_MAX_ITEMS),
  maxReceiveMessageBytes: z.natural().min(1).default(DEFAULT_MAX_RECEIVE_MESSAGE_BYTES),
})

/** Fully resolved gRPC adapter values. */
export interface AcxGrpcBackendOptions {
  readonly grpcTarget: string
  readonly transportSecurity: GrpcTransportSecurity
  readonly timeoutMs: number
  readonly pageSize: number
  readonly maxItems: number
  readonly maxReceiveMessageBytes: number
}

type UnaryCallback<Response> = (error: ServiceError | null, response: Response) => void

type UnaryMethod<Request, Response> = (
  request: Request,
  metadata: Metadata,
  options: Partial<CallOptions>,
  callback: UnaryCallback<Response>,
) => ClientUnaryCall

/** Narrow generated-client surface used by the adapter and its tests. */
export interface AcxGrpcClients {
  readonly getApp: UnaryMethod<GetAppRequest, App>
  readonly getPersona: UnaryMethod<GetPersonaRequest, Persona>
  readonly listDatasets: UnaryMethod<ListDatasetsRequest, ListDatasetsResponse>
  readonly retrieveChunks: UnaryMethod<RetrieveChunksRequest, RetrieveChunksResponse>
  close(): void
}

/** Sanitized gRPC failure that never includes credentials or remote error details. */
export class AcxBackendGrpcError extends Error {
  /** Create one adapter-owned failure. */
  public constructor(message: string, options?: ErrorOptions, readonly statusCode?: status) {
    super(`@acx/dsh-agent-runtime/backend-grpc: ${message}`, options)
    this.name = 'AcxBackendGrpcError'
  }
}

const MAX_INT64 = 9_223_372_036_854_775_807n
const MAX_UINT64 = 18_446_744_073_709_551_615n
// Keep matching ASCII-only: Unicode case folding would admit non-ASCII token characters.
const BEARER_AUTHORIZATION = /^[Bb][Ee][Aa][Rr][Ee][Rr] +[A-Za-z0-9._~+/-]+=*$/u
const HOST_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u
const WEEKDAYS = Object.freeze([
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] satisfies readonly AcxWeekday[])
const EMPTY_TASK_SOPS = Object.freeze([])
const EMPTY_CHUNKS: readonly KnowledgeChunk[] = Object.freeze([])

/** ACX backend implementation using the Go server's native gRPC listener. */
export class AcxGrpcBackend implements AcxAgentBackend {
  readonly #clients: AcxGrpcClients
  readonly #maxItems: number
  readonly #now: () => number
  readonly #pageSize: number
  readonly #timeoutMs: number
  #closed = false

  /** Create one adapter with process-lifetime gRPC channels. */
  public constructor(
    options: AcxGrpcBackendOptions,
    dependencies: { readonly clients?: AcxGrpcClients; readonly now?: () => number } = {},
  ) {
    const resolved = validateOptions(options)
    this.#clients = dependencies.clients ?? createClients(resolved)
    this.#maxItems = resolved.maxItems
    this.#pageSize = resolved.pageSize
    this.#timeoutMs = resolved.timeoutMs
    this.#now = dependencies.now ?? Date.now
  }

  /** Resolve the current App, Persona, and knowledge bases for one turn. */
  public async resolveTurnContext(
    binding: AcxAppBinding,
    input: AcxTurnResolutionInput,
    signal: AbortSignal,
  ): Promise<AcxTurnContext> {
    this.#assertOpen()
    const authorization = requireAuthorization(input.access)
    const appId = requireUint64(String(binding.appId), 'binding.appId')
    const concurrentCalls = new AbortController()
    const forwardAbort = (): void => concurrentCalls.abort(signal.reason)
    if (signal.aborted) forwardAbort()
    else signal.addEventListener('abort', forwardAbort, { once: true })

    let rawApp: App
    let rawPersona: Persona
    let rawDatasets: readonly Dataset[]
    try {
      [rawApp, rawPersona, rawDatasets] = await Promise.all([
        this.#call(
          'AppService.GetApp',
          this.#clients.getApp,
          { id: appId },
          authorization,
          concurrentCalls.signal,
        ),
        this.#call(
          'PersonaService.GetPersona',
          this.#clients.getPersona,
          { appId },
          authorization,
          concurrentCalls.signal,
        ),
        this.#listDatasets(appId, authorization, concurrentCalls.signal),
      ])
    } catch (error: unknown) {
      concurrentCalls.abort(error)
      throw error
    } finally {
      signal.removeEventListener('abort', forwardAbort)
    }

    return Object.freeze({
      app: parseApp(rawApp, binding, appId),
      persona: parsePersona(rawPersona, appId),
      knowledgeBases: Object.freeze(rawDatasets.map((dataset, index) =>
        parseKnowledgeBase(dataset, appId, `datasets[${index}]`))),
      // Go does not expose the Python Task V2 SOP catalog yet.
      taskSops: EMPTY_TASK_SOPS,
      resolvedAt: this.#now(),
    })
  }

  /** Retrieve knowledge chunks from the exact runtime-owned allowlist. */
  public async searchKnowledge(
    request: KnowledgeSearchRequest,
    context: KnowledgeSearchContext,
    signal: AbortSignal,
  ): Promise<readonly KnowledgeChunk[]> {
    this.#assertOpen()
    if (context.allowedKnowledgeBaseIds.length === 0) return EMPTY_CHUNKS
    const appId = requireUint64(String(context.appId), 'context.appId')
    const datasetIds = context.allowedKnowledgeBaseIds.map((id, index) =>
      requireUint64(String(id), `context.allowedKnowledgeBaseIds[${index}]`))
    const authorization = requireAuthorization(context.access)
    let response: RetrieveChunksResponse
    try {
      response = await this.#call('KnowledgeBaseService.RetrieveChunks', this.#clients.retrieveChunks, {
        appId,
        query: request.query,
        limit: request.maxResults,
        datasetIds,
        userMetadata: { ...context.userMetadata },
        appTimezone: context.appTimezone ?? '',
        scoreThreshold: request.minScore,
      }, authorization, signal)
    } catch (error: unknown) {
      if (error instanceof KnowledgeError) throw error
      if (error instanceof AcxBackendGrpcError
        && (error.statusCode === status.UNAUTHENTICATED || error.statusCode === status.PERMISSION_DENIED)) {
        throw new KnowledgeError('ACX knowledge access was denied', 'KNOWLEDGE_ACCESS_DENIED')
      }
      throw new KnowledgeError('ACX knowledge retrieval failed', 'KNOWLEDGE_BACKEND_FAILURE', {
        cause: error,
      })
    }
    return parseChunks(response, new Set(datasetIds), request)
  }

  /** Close channels owned by this adapter. */
  public close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#clients.close()
  }

  async #listDatasets(
    appId: string,
    authorization: string,
    signal: AbortSignal,
  ): Promise<readonly Dataset[]> {
    const items: Dataset[] = []
    const ids = new Set<string>()
    let total: number | undefined
    while (total === undefined || items.length < total) {
      const response = await this.#call('KnowledgeBaseService.ListDatasets', this.#clients.listDatasets, {
        appId,
        offset: items.length,
        size: this.#pageSize,
        keyword: '',
        isEnabled: undefined,
      }, authorization, signal)
      requireNonNegativeInteger(response.total, 'ListDatasets response.total')
      if (total === undefined) {
        total = response.total
        if (total > this.#maxItems) {
          throw backendError(`datasets total exceeds maxItems (${this.#maxItems})`)
        }
      } else if (response.total !== total) {
        throw backendError('datasets total changed during pagination')
      }
      if (response.datasets.length > this.#pageSize || items.length + response.datasets.length > total) {
        throw backendError('datasets page exceeds its requested or reported size')
      }
      if (items.length < total && response.datasets.length === 0) {
        throw backendError('datasets pagination ended before reported total')
      }
      for (const dataset of response.datasets) {
        const id = requireUint64(dataset.id, `datasets[${items.length}].id`)
        if (ids.has(id)) throw backendError(`datasets contains duplicate id ${id}`)
        ids.add(id)
        items.push(dataset)
      }
    }
    return items
  }

  #call<Request, Response>(
    operation: string,
    method: UnaryMethod<Request, Response>,
    request: Request,
    authorization: string,
    signal: AbortSignal,
  ): Promise<Response> {
    if (signal.aborted) return Promise.reject(signal.reason)
    const metadata = new Metadata()
    metadata.set('authorization', authorization)
    const deadline = new Date(Date.now() + this.#timeoutMs)

    return new Promise<Response>((resolve, reject) => {
      let settled = false
      let call: ClientUnaryCall | undefined
      const finish = (action: () => void): void => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', abort)
        action()
      }
      const abort = (): void => {
        call?.cancel()
        finish(() => reject(signal.reason))
      }
      signal.addEventListener('abort', abort, { once: true })
      try {
        call = method(request, metadata, { deadline }, (error, response) => {
          if (error !== null) {
            finish(() => reject(grpcError(operation, error)))
            return
          }
          finish(() => resolve(response))
        })
      } catch {
        finish(() => reject(new AcxBackendGrpcError(`${operation} could not start`)))
        return
      }
      if (signal.aborted) abort()
    })
  }

  #assertOpen(): void {
    if (this.#closed) throw backendError('backend is closed')
  }
}

/** Register the gRPC implementation and close its channels with the plugin scope. */
export function apply(ctx: Context, config: Config): void {
  ctx.effect(() => {
    const backend = new AcxGrpcBackend(resolveConfig(config))
    try {
      const unregister = ctx.acxAgentRuntime.registerBackend(backend)
      return () => {
        unregister()
        backend.close()
      }
    } catch (error: unknown) {
      backend.close()
      throw error
    }
  }, 'acx-agent-backend-grpc.apply()')
}

function createClients(options: AcxGrpcBackendOptions): AcxGrpcClients {
  const channelCredentials = resolveChannelCredentials(options.transportSecurity)
  const channelOptions = {
    'grpc.max_receive_message_length': options.maxReceiveMessageBytes,
  }
  const app = new AppServiceClient(options.grpcTarget, channelCredentials, channelOptions)
  const persona = new PersonaServiceClient(options.grpcTarget, channelCredentials, channelOptions)
  const knowledge = new KnowledgeBaseServiceClient(options.grpcTarget, channelCredentials, channelOptions)
  return {
    getApp: app.getApp.bind(app),
    getPersona: persona.getPersona.bind(persona),
    listDatasets: knowledge.listDatasets.bind(knowledge),
    retrieveChunks: knowledge.retrieveChunks.bind(knowledge),
    close: () => {
      app.close()
      persona.close()
      knowledge.close()
    },
  }
}

function resolveChannelCredentials(security: GrpcTransportSecurity): ChannelCredentials {
  return security === 'tls' ? credentials.createSsl() : credentials.createInsecure()
}

function parseApp(value: App, binding: AcxAppBinding, expectedId: string): AcxApp {
  const id = requireUint64(value.id, 'GetApp response.id')
  if (id !== expectedId) throw backendError('GetApp response id does not match binding.appId')
  if (value.status !== 1) throw backendError(`App ${id} is not active`)
  if (value.name.length === 0) throw backendError('GetApp response.name must not be empty')
  return Object.freeze({
    id: AppId(id),
    tenantId: binding.tenantId,
    name: value.name,
    ...(value.description === '' ? {} : { description: value.description }),
    ...(value.timezone === '' ? {} : { timezone: value.timezone }),
    conversationMode: parseConversationMode(value.conversationMode),
  })
}

function parsePersona(value: Persona, expectedAppId: string): AcxPersona {
  if (requireUint64(value.appId, 'GetPersona response.app_id') !== expectedAppId) {
    throw backendError('GetPersona response app_id does not match binding.appId')
  }
  const historyUserTurns = value.historyUserTurns
  if (historyUserTurns !== undefined
    && (!Number.isInteger(historyUserTurns) || historyUserTurns < 0 || historyUserTurns > 20)) {
    throw backendError('GetPersona response.history_user_turns must be an integer from 0 through 20')
  }
  return Object.freeze({
    ...(value.name === '' ? {} : { name: value.name }),
    ...(value.description === '' ? {} : { description: value.description }),
    ...(value.tone === '' ? {} : { tone: value.tone }),
    ...(value.responsibilities === '' ? {} : { responsibilities: value.responsibilities }),
    ...(value.handoverConditions === '' ? {} : { handoverConditions: value.handoverConditions }),
    ...(historyUserTurns === undefined || historyUserTurns === 0 ? {} : { historyUserTurns }),
  })
}

function parseKnowledgeBase(value: Dataset, expectedAppId: string, label: string): AcxKnowledgeBase {
  if (requireUint64(value.appId, `${label}.app_id`) !== expectedAppId) {
    throw backendError(`${label}.app_id does not match binding.appId`)
  }
  const id = requireUint64(value.id, `${label}.id`)
  if (value.name.length === 0) throw backendError(`${label}.name must not be empty`)
  return Object.freeze({
    id: KnowledgeBaseId(id),
    name: value.name,
    ...(value.description === '' ? {} : { description: value.description }),
    enabled: value.enabled,
    ...parseSelectionPolicy(value, label),
  })
}

function parseSelectionPolicy(
  value: Dataset,
  label: string,
): { readonly selectionPolicy?: AcxSelectionPolicy } {
  const schedule = parseSelectionSchedule(value, label)
  const requiredTagGroups: readonly AcxRequiredTagGroup[] = Object.freeze(
    value.tagFilters.map((filter, index) => {
      const filterLabel = `${label}.tag_filters[${index}]`
      if (filter.groupKey.length === 0) {
        throw backendError(`${filterLabel}.group_key must not be empty`)
      }
      return Object.freeze({
        groupKey: filter.groupKey,
        anyOfTagIds: Object.freeze(filter.tagIds.map((id, tagIndex) =>
          requireUint64(id, `${filterLabel}.tag_ids[${tagIndex}]`))),
      })
    }),
  )
  if (schedule === undefined && requiredTagGroups.length === 0) return {}
  return {
    selectionPolicy: Object.freeze({
      ...(schedule === undefined ? {} : { scheduleAlternatives: Object.freeze([schedule]) }),
      ...(requiredTagGroups.length === 0 ? {} : { requiredTagGroups }),
    }),
  }
}

function parseSelectionSchedule(value: Dataset, label: string): AcxSelectionSchedule | undefined {
  const startsAtUnixSeconds = parseOptionalUnixSeconds(value.startTs, `${label}.start_ts`)
  const endsAtUnixSeconds = parseOptionalUnixSeconds(value.endTs, `${label}.end_ts`)
  const dailyStartSecond = parseDailySecond(value.dailyStartSeconds, `${label}.daily_start_seconds`)
  const dailyEndSecond = parseDailySecond(value.dailyEndSeconds, `${label}.daily_end_seconds`)
  const activeWeekdays = parseActiveWeekdays(value.weekdaysBitmask, `${label}.weekdays_bitmask`)
  if (startsAtUnixSeconds === undefined
    && endsAtUnixSeconds === undefined
    && dailyStartSecond === undefined
    && dailyEndSecond === undefined
    && activeWeekdays === undefined) return undefined
  return Object.freeze({
    ...(startsAtUnixSeconds === undefined ? {} : { startsAtUnixSeconds }),
    ...(endsAtUnixSeconds === undefined ? {} : { endsAtUnixSeconds }),
    ...(dailyStartSecond === undefined ? {} : { dailyStartSecond }),
    ...(dailyEndSecond === undefined ? {} : { dailyEndSecond }),
    ...(activeWeekdays === undefined ? {} : { activeWeekdays }),
  })
}

function parseOptionalUnixSeconds(value: string, label: string): string | undefined {
  if (!/^\d+$/u.test(value) || BigInt(value) > MAX_INT64) {
    throw backendError(`${label} must be a non-negative int64 string`)
  }
  return value === '0' ? undefined : value
}

function parseDailySecond(value: number, label: string): number | undefined {
  if (!Number.isInteger(value) || value < 0 || value > 86_399) {
    throw backendError(`${label} must be an integer from 0 through 86399`)
  }
  return value === 0 ? undefined : value
}

function parseActiveWeekdays(value: number, label: string): readonly AcxWeekday[] | undefined {
  if (!Number.isInteger(value) || value < 0 || value > 127) {
    throw backendError(`${label} must be an integer from 0 through 127`)
  }
  if (value === 0 || value === 127) return undefined
  return Object.freeze(WEEKDAYS.filter((_, index) => (value & (1 << index)) !== 0))
}

function parseChunks(
  value: RetrieveChunksResponse,
  allowed: ReadonlySet<string>,
  request: KnowledgeSearchRequest,
): readonly KnowledgeChunk[] {
  if (value.chunks.length > request.maxResults) {
    throw invalidKnowledge('RetrieveChunks returned too many chunks')
  }
  const ids = new Set<string>()
  return Object.freeze(value.chunks.map((chunk, index) => {
    const label = `RetrieveChunks response.chunks[${index}]`
    const id = requireUint64(chunk.chunkId, `${label}.chunk_id`, invalidKnowledge)
    if (ids.has(id)) throw invalidKnowledge(`${label}.chunk_id is duplicated`)
    ids.add(id)
    const knowledgeBaseId = requireUint64(chunk.datasetId, `${label}.dataset_id`, invalidKnowledge)
    if (!allowed.has(knowledgeBaseId)) {
      throw new KnowledgeError(
        'ACX backend returned a chunk outside the turn allowlist',
        'KNOWLEDGE_SCOPE_VIOLATION',
      )
    }
    if (!Number.isFinite(chunk.score) || chunk.score < request.minScore || chunk.score > 1) {
      throw invalidKnowledge(`${label}.score is outside the requested range`)
    }
    return Object.freeze({
      id: KnowledgeChunkId(id),
      documentId: KnowledgeDocumentId(requireUint64(
        chunk.documentId,
        `${label}.document_id`,
        invalidKnowledge,
      )),
      knowledgeBaseId: KnowledgeBaseId(knowledgeBaseId),
      documentName: chunk.documentName,
      documentUrl: chunk.documentUrl,
      documentFileId: chunk.documentFileId,
      text: chunk.text,
      score: chunk.score,
    })
  }))
}

type ErrorFactory = (message: string) => Error

function requireUint64(value: string, label: string, error: ErrorFactory = backendError): string {
  if (!/^[1-9]\d*$/u.test(value) || BigInt(value) > MAX_UINT64) {
    throw error(`${label} must be a positive uint64 string`)
  }
  return value
}

function requireNonNegativeInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw backendError(`${label} must be a non-negative integer`)
  }
}

function parseConversationMode(value: AppConversationMode): AcxApp['conversationMode'] {
  if (value === AppConversationMode.APP_CONVERSATION_MODE_AGENT) return 'agent'
  if (value === AppConversationMode.APP_CONVERSATION_MODE_UNSPECIFIED
    || value === AppConversationMode.APP_CONVERSATION_MODE_STRATEGY) return 'strategy'
  throw backendError('GetApp response.conversation_mode is unknown')
}

function requireAuthorization(access: AcxBackendAccess | undefined): string {
  if (access === undefined || !BEARER_AUTHORIZATION.test(access.authorization)) {
    throw new KnowledgeError('valid per-turn ACX authorization is required', 'KNOWLEDGE_ACCESS_DENIED')
  }
  return access.authorization
}

function resolveConfig(config: Config): AcxGrpcBackendOptions {
  return validateOptions({
    grpcTarget: config.grpcTarget,
    transportSecurity: config.transportSecurity ?? 'plaintext',
    timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    pageSize: config.pageSize ?? DEFAULT_PAGE_SIZE,
    maxItems: config.maxItems ?? DEFAULT_MAX_ITEMS,
    maxReceiveMessageBytes: config.maxReceiveMessageBytes ?? DEFAULT_MAX_RECEIVE_MESSAGE_BYTES,
  })
}

function validateOptions(options: AcxGrpcBackendOptions): AcxGrpcBackendOptions {
  validateGrpcTarget(options.grpcTarget)
  for (const [field, value] of Object.entries({
    timeoutMs: options.timeoutMs,
    pageSize: options.pageSize,
    maxItems: options.maxItems,
    maxReceiveMessageBytes: options.maxReceiveMessageBytes,
  })) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw backendError(`${field} must be a positive safe integer`)
    }
  }
  if (options.timeoutMs > MAX_TIMEOUT_MS) {
    throw backendError(`timeoutMs must be at most ${MAX_TIMEOUT_MS}`)
  }
  if (options.pageSize > 100) throw backendError('pageSize must be at most 100')
  return Object.freeze({ ...options })
}

function validateGrpcTarget(target: string): void {
  const separator = target.lastIndexOf(':')
  const hostname = target.slice(0, separator)
  const portText = target.slice(separator + 1)
  const port = Number(portText)
  if (separator <= 0
    || hostname.length > 253
    || !hostname.split('.').every(label => HOST_LABEL.test(label))
    || !/^\d{1,5}$/u.test(portText)
    || port < 1
    || port > 65_535) {
    throw backendError('grpcTarget must be a DNS hostname and port, for example acx-studio-server:9800')
  }
}

function grpcError(operation: string, error: ServiceError): AcxBackendGrpcError {
  const code = status[error.code] ?? `code ${error.code}`
  return new AcxBackendGrpcError(`${operation} failed with ${code}`, undefined, error.code)
}

function backendError(message: string): AcxBackendGrpcError {
  return new AcxBackendGrpcError(message)
}

function invalidKnowledge(message: string): KnowledgeError {
  return new KnowledgeError(message, 'KNOWLEDGE_INVALID_RESPONSE')
}
