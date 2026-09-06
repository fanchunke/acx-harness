/** HTTP adapter for current ACX backend Agent context and knowledge APIs. */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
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
  type AcxTurnContext,
  type AcxTurnResolutionInput,
  type KnowledgeChunk,
  type KnowledgeSearchContext,
  type KnowledgeSearchRequest,
} from './index.js'

/** Stable Cordis plugin name. */
export const name = 'acx-agent-backend-http'

/** Runtime service receiving the backend adapter. */
export const inject = ['acxAgentRuntime']

export const DEFAULT_TIMEOUT_MS = 5_000
export const DEFAULT_PAGE_SIZE = 100
export const DEFAULT_MAX_ITEMS = 1_000
export const DEFAULT_MAX_RESPONSE_BYTES = 1_048_576
export const MAX_TIMEOUT_MS = 2_147_483_647

/** ACX backend HTTP adapter configuration. */
export interface Config {
  readonly backendBaseUrl: string
  readonly timeoutMs?: number
  readonly pageSize?: number
  readonly maxItems?: number
  readonly maxResponseBytes?: number
}

/** Loader validation and defaults. */
export const Config: z<Config> = z.object({
  backendBaseUrl: z.string().required(),
  timeoutMs: z.natural().min(1).max(MAX_TIMEOUT_MS).default(DEFAULT_TIMEOUT_MS),
  pageSize: z.natural().min(1).max(100).default(DEFAULT_PAGE_SIZE),
  maxItems: z.natural().min(1).default(DEFAULT_MAX_ITEMS),
  maxResponseBytes: z.natural().min(1).default(DEFAULT_MAX_RESPONSE_BYTES),
})

/** Fully resolved adapter values. */
export interface AcxHttpBackendOptions {
  readonly backendBaseUrl: string
  readonly timeoutMs: number
  readonly pageSize: number
  readonly maxItems: number
  readonly maxResponseBytes: number
}

/** Fetch-compatible dependency used by adapter tests. */
export type FetchImplementation = typeof globalThis.fetch

/** Safe HTTP adapter failure that omits response bodies and credentials. */
export class AcxBackendHttpError extends Error {
  /** Create a non-sensitive adapter error. */
  constructor(message: string) {
    super(`@acx/dsh-agent-runtime/backend-http: ${message}`)
    this.name = 'AcxBackendHttpError'
  }
}

const GET_APP_PATH = '/laiye.acx.studio.v1.AppService/GetApp'
const GET_PERSONA_PATH = '/laiye.acx.studio.v1.PersonaService/GetPersona'
const LIST_DATASETS_PATH = '/laiye.acx.studio.v1.KnowledgeBaseService/ListDatasets'
const RETRIEVE_CHUNKS_PATH = '/laiye.acx.studio.v1.KnowledgeBaseService/RetrieveChunks'
const MAX_UINT64 = 18_446_744_073_709_551_615n
const BEARER_AUTHORIZATION = /^Bearer +[^,\s]+$/iu
const EMPTY_TASK_SOPS = Object.freeze([])
const EMPTY_CHUNKS: readonly KnowledgeChunk[] = Object.freeze([])

/** ACX backend implementation using existing generic gRPC HTTP routes. */
export class AcxHttpBackend implements AcxAgentBackend {
  readonly #client: BackendHttpClient
  readonly #maxItems: number
  readonly #now: () => number
  readonly #pageSize: number

  /** Create an uncached backend adapter. */
  constructor(
    options: AcxHttpBackendOptions,
    dependencies: { readonly fetch?: FetchImplementation; readonly now?: () => number } = {},
  ) {
    const resolved = validateOptions(options)
    this.#client = new BackendHttpClient(resolved, dependencies.fetch)
    this.#maxItems = resolved.maxItems
    this.#pageSize = resolved.pageSize
    this.#now = dependencies.now ?? Date.now
  }

  /** Resolve the current App, Persona, and knowledge bases for one turn. */
  async resolveTurnContext(
    binding: AcxAppBinding,
    input: AcxTurnResolutionInput,
    signal: AbortSignal,
  ): Promise<AcxTurnContext> {
    const authorization = requireAuthorization(input.access)
    const appId = requireUint64(String(binding.appId), 'binding.appId')
    const [rawApp, rawPersona, rawDatasets] = await Promise.all([
      this.#client.postJson(GET_APP_PATH, { id: appId }, authorization, signal),
      this.#client.postJson(GET_PERSONA_PATH, { app_id: appId }, authorization, signal),
      this.#listDatasets(appId, authorization, signal),
    ])
    const app = parseApp(rawApp, binding, appId)
    const persona = parsePersona(rawPersona, appId)
    const knowledgeBases = Object.freeze(rawDatasets.map((item, index) =>
      parseKnowledgeBase(item, appId, `datasets[${index}]`)))

    return Object.freeze({
      app,
      persona,
      knowledgeBases,
      // Current Go APIs do not expose Python Task V2 instructions or actions.
      // Intent records are deliberately not converted into executable Task SOPs.
      taskSops: EMPTY_TASK_SOPS,
      resolvedAt: this.#now(),
    })
  }

  /** Retrieve knowledge chunks from the exact runtime-owned allowlist. */
  async searchKnowledge(
    request: KnowledgeSearchRequest,
    context: KnowledgeSearchContext,
    signal: AbortSignal,
  ): Promise<readonly KnowledgeChunk[]> {
    if (context.allowedKnowledgeBaseIds.length === 0) return EMPTY_CHUNKS
    const appId = requireUint64(String(context.appId), 'context.appId')
    const datasetIds = context.allowedKnowledgeBaseIds.map((id, index) =>
      requireUint64(String(id), `context.allowedKnowledgeBaseIds[${index}]`))
    const authorization = requireAuthorization(context.access)
    let response: unknown
    try {
      response = await this.#client.postJson(RETRIEVE_CHUNKS_PATH, {
        app_id: appId,
        query: request.query,
        limit: request.maxResults,
        dataset_ids: datasetIds,
        user_metadata: { ...context.userMetadata },
        ...(context.appTimezone === undefined ? {} : { app_timezone: context.appTimezone }),
        score_threshold: request.minScore,
      }, authorization, signal)
    } catch (error: unknown) {
      if (error instanceof KnowledgeError) throw error
      throw new KnowledgeError('ACX knowledge retrieval failed', 'KNOWLEDGE_BACKEND_FAILURE', {
        cause: error,
      })
    }
    return parseChunks(response, new Set(datasetIds), request)
  }

  async #listDatasets(
    appId: string,
    authorization: string,
    signal: AbortSignal,
  ): Promise<readonly unknown[]> {
    const items: unknown[] = []
    const ids = new Set<string>()
    let total: number | undefined
    while (total === undefined || items.length < total) {
      const response = requireRecord(await this.#client.postJson(LIST_DATASETS_PATH, {
        app_id: appId,
        offset: items.length,
        size: this.#pageSize,
      }, authorization, signal), 'ListDatasets response')
      assertKnownFields(response, new Set(['datasets', 'total']), 'ListDatasets response')
      const page = response.datasets ?? []
      if (!Array.isArray(page)) throw backendError('ListDatasets response.datasets must be an array')
      const pageTotal = readNonNegativeInteger(response, 'total', 'ListDatasets response')
      if (total === undefined) {
        total = pageTotal
        if (total > this.#maxItems) throw backendError(`datasets total exceeds maxItems (${this.#maxItems})`)
      } else if (pageTotal !== total) {
        throw backendError('datasets total changed during pagination')
      }
      if (page.length > this.#pageSize || items.length + page.length > total) {
        throw backendError('datasets page exceeds its requested or reported size')
      }
      if (items.length < total && page.length === 0) {
        throw backendError('datasets pagination ended before reported total')
      }
      for (const [index, item] of page.entries()) {
        const id = readRequiredUint64(requireRecord(item, `datasets[${items.length + index}]`), 'id', 'dataset')
        if (ids.has(id)) throw backendError(`datasets contains duplicate id ${id}`)
        ids.add(id)
        items.push(item)
      }
    }
    return items
  }
}

/** Register the HTTP implementation with the ACX Agent runtime. */
export function apply(ctx: Context, config: Config): void {
  ctx.acxAgentRuntime.registerBackend(new AcxHttpBackend(resolveConfig(config)))
}

class BackendHttpClient {
  readonly #baseUrl: string
  readonly #fetch: FetchImplementation
  readonly #maxResponseBytes: number
  readonly #timeoutMs: number

  constructor(options: AcxHttpBackendOptions, fetchImplementation = globalThis.fetch) {
    this.#baseUrl = options.backendBaseUrl
    this.#fetch = fetchImplementation
    this.#maxResponseBytes = options.maxResponseBytes
    this.#timeoutMs = options.timeoutMs
  }

  async postJson(
    path: string,
    body: Readonly<Record<string, unknown>>,
    authorization: string,
    signal: AbortSignal,
  ): Promise<unknown> {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(this.#timeoutMs)])
    let response: Response
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          Authorization: authorization,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: requestSignal,
      })
    } catch {
      if (requestSignal.aborted) throw requestSignal.reason
      throw backendError(`${path} request failed`)
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw backendError(`${path} returned HTTP ${response.status}`)
    }
    const declared = response.headers.get('content-length')
    if (declared !== null && /^\d+$/u.test(declared) && Number(declared) > this.#maxResponseBytes) {
      await response.body?.cancel().catch(() => undefined)
      throw backendError(`${path} response exceeds maxResponseBytes (${this.#maxResponseBytes})`)
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > this.#maxResponseBytes) {
      throw backendError(`${path} response exceeds maxResponseBytes (${this.#maxResponseBytes})`)
    }
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      throw backendError(`${path} returned invalid UTF-8`)
    }
    try {
      return JSON.parse(text) as unknown
    } catch {
      throw backendError(`${path} returned invalid JSON`)
    }
  }
}

const APP_FIELDS = new Set([
  'id', 'name', 'description', 'timezone', 'annotations', 'status', 'created_at',
  'updated_at', 'deleted_at', 'created_by', 'updated_by', 'conversation_mode',
])
const PERSONA_FIELDS = new Set([
  'id', 'app_id', 'name', 'avatar_url', 'greeting', 'description', 'tone',
  'responsibilities', 'handover_conditions', 'model_config', 'created_at', 'updated_at',
  'history_user_turns',
])
const DATASET_FIELDS = new Set([
  'id', 'app_id', 'name', 'description', 'embedding_provider_id', 'embedding_model_name',
  'rerank_provider_id', 'rerank_model_name', 'chunk_strategy', 'version_hash', 'enabled',
  'start_ts', 'end_ts', 'daily_start_seconds', 'daily_end_seconds', 'weekdays_bitmask',
  'tag_filters', 'metadata', 'created_at', 'updated_at', 'document_count',
  'web_refresh_enabled', 'web_refresh_cron_expr', 'web_refresh_timezone',
])
const CHUNK_FIELDS = new Set([
  'chunk_id', 'document_id', 'dataset_id', 'document_name', 'document_url',
  'document_file_id', 'text', 'score',
])

function parseApp(value: unknown, binding: AcxAppBinding, expectedId: string): AcxApp {
  const record = requireRecord(value, 'GetApp response')
  assertKnownFields(record, APP_FIELDS, 'GetApp response')
  const id = readRequiredUint64(record, 'id', 'GetApp response')
  if (id !== expectedId) throw backendError('GetApp response id does not match binding.appId')
  if (readNonNegativeInteger(record, 'status', 'GetApp response') !== 1) {
    throw backendError(`App ${id} is not active`)
  }
  const description = readString(record, 'description', 'GetApp response')
  const timezone = readString(record, 'timezone', 'GetApp response')
  return Object.freeze({
    id: AppId(id),
    tenantId: binding.tenantId,
    name: readRequiredString(record, 'name', 'GetApp response'),
    ...(description === '' ? {} : { description }),
    ...(timezone === '' ? {} : { timezone }),
    conversationMode: parseConversationMode(record.conversation_mode),
  })
}

function parsePersona(value: unknown, expectedAppId: string): AcxPersona {
  const record = requireRecord(value, 'GetPersona response')
  assertKnownFields(record, PERSONA_FIELDS, 'GetPersona response')
  const appId = readRequiredUint64(record, 'app_id', 'GetPersona response')
  if (appId !== expectedAppId) throw backendError('GetPersona response app_id does not match binding.appId')
  const values = {
    name: readString(record, 'name', 'GetPersona response'),
    description: readString(record, 'description', 'GetPersona response'),
    tone: readString(record, 'tone', 'GetPersona response'),
    responsibilities: readString(record, 'responsibilities', 'GetPersona response'),
    handoverConditions: readString(record, 'handover_conditions', 'GetPersona response'),
  }
  const historyUserTurns = record.history_user_turns
  if (historyUserTurns !== undefined
    && (!Number.isInteger(historyUserTurns) || Number(historyUserTurns) < 1 || Number(historyUserTurns) > 20)) {
    throw backendError('GetPersona response.history_user_turns must be an integer from 1 through 20')
  }
  return Object.freeze({
    ...Object.fromEntries(Object.entries(values).filter(([, field]) => field !== '')),
    ...(historyUserTurns === undefined ? {} : { historyUserTurns: Number(historyUserTurns) }),
  })
}

function parseKnowledgeBase(value: unknown, expectedAppId: string, label: string): AcxKnowledgeBase {
  const record = requireRecord(value, label)
  assertKnownFields(record, DATASET_FIELDS, label)
  if (readRequiredUint64(record, 'app_id', label) !== expectedAppId) {
    throw backendError(`${label}.app_id does not match binding.appId`)
  }
  const description = readString(record, 'description', label)
  const enabled = record.enabled ?? false
  if (typeof enabled !== 'boolean') throw backendError(`${label}.enabled must be a boolean`)
  return Object.freeze({
    id: KnowledgeBaseId(readRequiredUint64(record, 'id', label)),
    name: readRequiredString(record, 'name', label),
    ...(description === '' ? {} : { description }),
    enabled,
  })
}

function parseChunks(
  value: unknown,
  allowed: ReadonlySet<string>,
  request: KnowledgeSearchRequest,
): readonly KnowledgeChunk[] {
  const response = requireRecord(value, 'RetrieveChunks response')
  assertKnownFields(response, new Set(['chunks']), 'RetrieveChunks response')
  const rawChunks = response.chunks ?? []
  if (!Array.isArray(rawChunks)) throw invalidKnowledge('RetrieveChunks response.chunks must be an array')
  if (rawChunks.length > request.maxResults) throw invalidKnowledge('RetrieveChunks returned too many chunks')
  const ids = new Set<string>()
  return Object.freeze(rawChunks.map((value, index) => {
    const label = `RetrieveChunks response.chunks[${index}]`
    const record = requireRecord(value, label, invalidKnowledge)
    assertKnownFields(record, CHUNK_FIELDS, label, invalidKnowledge)
    const id = readRequiredUint64(record, 'chunk_id', label, invalidKnowledge)
    if (ids.has(id)) throw invalidKnowledge(`${label}.chunk_id is duplicated`)
    ids.add(id)
    const knowledgeBaseId = readRequiredUint64(record, 'dataset_id', label, invalidKnowledge)
    if (!allowed.has(knowledgeBaseId)) {
      throw new KnowledgeError('ACX backend returned a chunk outside the turn allowlist', 'KNOWLEDGE_SCOPE_VIOLATION')
    }
    const score = record.score ?? 0
    if (typeof score !== 'number' || !Number.isFinite(score) || score < request.minScore || score > 1) {
      throw invalidKnowledge(`${label}.score is outside the requested range`)
    }
    return Object.freeze({
      id: KnowledgeChunkId(id),
      documentId: KnowledgeDocumentId(readRequiredUint64(record, 'document_id', label, invalidKnowledge)),
      knowledgeBaseId: KnowledgeBaseId(knowledgeBaseId),
      documentName: readString(record, 'document_name', label, invalidKnowledge),
      documentUrl: readString(record, 'document_url', label, invalidKnowledge),
      documentFileId: readString(record, 'document_file_id', label, invalidKnowledge),
      text: readString(record, 'text', label, invalidKnowledge),
      score,
    })
  }))
}

type ErrorFactory = (message: string) => Error

function requireRecord(
  value: unknown,
  label: string,
  error: ErrorFactory = backendError,
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw error(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

function assertKnownFields(
  record: Readonly<Record<string, unknown>>,
  fields: ReadonlySet<string>,
  label: string,
  error: ErrorFactory = backendError,
): void {
  for (const field of Object.keys(record)) {
    if (!fields.has(field)) throw error(`${label} contains an unrecognized ProtoJSON field`)
  }
}

function readRequiredUint64(
  record: Readonly<Record<string, unknown>>,
  field: string,
  label: string,
  error: ErrorFactory = backendError,
): string {
  const value = record[field]
  if (typeof value !== 'string') throw error(`${label}.${field} must be a uint64 string`)
  return requireUint64(value, `${label}.${field}`, error)
}

function requireUint64(value: string, label: string, error: ErrorFactory = backendError): string {
  if (!/^[1-9]\d*$/u.test(value) || BigInt(value) > MAX_UINT64) {
    throw error(`${label} must be a positive uint64 string`)
  }
  return value
}

function readString(
  record: Readonly<Record<string, unknown>>,
  field: string,
  label: string,
  error: ErrorFactory = backendError,
): string {
  const value = record[field]
  if (value === undefined) return ''
  if (typeof value !== 'string') throw error(`${label}.${field} must be a string`)
  return value
}

function readRequiredString(record: Readonly<Record<string, unknown>>, field: string, label: string): string {
  const value = readString(record, field, label)
  if (value.length === 0) throw backendError(`${label}.${field} must not be empty`)
  return value
}

function readNonNegativeInteger(record: Readonly<Record<string, unknown>>, field: string, label: string): number {
  const value = record[field] ?? 0
  if (!Number.isInteger(value) || Number(value) < 0) {
    throw backendError(`${label}.${field} must be a non-negative integer`)
  }
  return Number(value)
}

function parseConversationMode(value: unknown): AcxApp['conversationMode'] {
  if (value === 2 || value === 'APP_CONVERSATION_MODE_AGENT') return 'agent'
  if (value === undefined || value === 0 || value === 1
    || value === 'APP_CONVERSATION_MODE_UNSPECIFIED'
    || value === 'APP_CONVERSATION_MODE_STRATEGY') return 'strategy'
  throw backendError('GetApp response.conversation_mode is unknown')
}

function requireAuthorization(access: AcxBackendAccess | undefined): string {
  if (access === undefined || !BEARER_AUTHORIZATION.test(access.authorization)) {
    throw backendError('per-turn access.authorization must contain one Bearer token')
  }
  return access.authorization
}

function resolveConfig(config: Config): AcxHttpBackendOptions {
  return validateOptions({
    backendBaseUrl: config.backendBaseUrl,
    timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    pageSize: config.pageSize ?? DEFAULT_PAGE_SIZE,
    maxItems: config.maxItems ?? DEFAULT_MAX_ITEMS,
    maxResponseBytes: config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
  })
}

function validateOptions(options: AcxHttpBackendOptions): AcxHttpBackendOptions {
  let url: URL
  try {
    url = new URL(options.backendBaseUrl)
  } catch {
    throw backendError('backendBaseUrl must be an absolute HTTP(S) URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw backendError('backendBaseUrl must use HTTP or HTTPS')
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw backendError('backendBaseUrl must not contain credentials, query, or fragment')
  }
  for (const [field, value] of Object.entries({
    timeoutMs: options.timeoutMs,
    pageSize: options.pageSize,
    maxItems: options.maxItems,
    maxResponseBytes: options.maxResponseBytes,
  })) {
    if (!Number.isSafeInteger(value) || value <= 0) throw backendError(`${field} must be a positive safe integer`)
  }
  if (options.timeoutMs > MAX_TIMEOUT_MS) throw backendError(`timeoutMs must be at most ${MAX_TIMEOUT_MS}`)
  if (options.pageSize > 100) throw backendError('pageSize must be at most 100')
  url.pathname = url.pathname.replace(/\/+$/u, '')
  return Object.freeze({ ...options, backendBaseUrl: url.toString().replace(/\/$/u, '') })
}

function backendError(message: string): AcxBackendHttpError {
  return new AcxBackendHttpError(message)
}

function invalidKnowledge(message: string): KnowledgeError {
  return new KnowledgeError(message, 'KNOWLEDGE_INVALID_RESPONSE')
}
