import { EventEmitter } from 'node:events'
import {
  Metadata,
  Server,
  ServerCredentials,
  status,
  type ClientUnaryCall,
  type ServiceError,
} from '@grpc/grpc-js'
import { describe, expect, it, vi } from 'vitest'
import {
  AppId,
  KnowledgeBaseId,
  TenantId,
  UserId,
} from '../src/index.js'
import {
  AcxGrpcBackend,
  Config,
  DEFAULT_MAX_ITEMS,
  DEFAULT_MAX_RECEIVE_MESSAGE_BYTES,
  DEFAULT_PAGE_SIZE,
  DEFAULT_TIMEOUT_MS,
  type AcxGrpcClients,
  type AcxGrpcBackendOptions,
} from '../src/backend-grpc.js'
import {
  App,
  AppConversationMode,
} from '../src/generated/laiye/acx/studio/v1/app.js'
import {
  AppServiceService,
  type AppServiceServer,
} from '../src/generated/laiye/acx/studio/v1/app_service.js'
import { Dataset } from '../src/generated/laiye/acx/studio/v1/knowledge_base.js'
import {
  KnowledgeBaseServiceService,
  type KnowledgeBaseServiceServer,
  type RetrieveChunksRequest,
} from '../src/generated/laiye/acx/studio/v1/knowledge_base_service.js'
import { Persona } from '../src/generated/laiye/acx/studio/v1/persona.js'
import {
  PersonaServiceService,
  type PersonaServiceServer,
} from '../src/generated/laiye/acx/studio/v1/persona_service.js'

const TEST_TOKEN = 'eyJhbGciOiJub25lIn0.test-payload.test-signature'
const REMOTE_DETAILS = 'private upstream diagnostic'
const REMOTE_METADATA = 'private upstream metadata'

describe('AcxGrpcBackend', () => {
  it('loads App, Persona, datasets, and knowledge through native gRPC', async () => {
    const authorizations: string[] = []
    const searches: RetrieveChunksRequest[] = []
    const server = new Server()
    server.addService(AppServiceService, {
      getApp(call, callback) {
        recordAuthorization(call.metadata, authorizations)
        callback(null, {
          ...App.decode(new Uint8Array()),
          id: call.request.id,
          name: 'Support',
          status: 1,
          timezone: 'Asia/Shanghai',
          conversationMode: AppConversationMode.APP_CONVERSATION_MODE_AGENT,
        })
      },
    } satisfies AppServiceServer)
    server.addService(PersonaServiceService, {
      getPersona(call, callback) {
        recordAuthorization(call.metadata, authorizations)
        callback(null, {
          ...Persona.decode(new Uint8Array()),
          id: '5',
          appId: call.request.appId,
          name: 'Xiaozhi',
          tone: 'Friendly',
          responsibilities: 'Answer product questions.',
          historyUserTurns: 0,
        })
      },
    } satisfies PersonaServiceServer)
    server.addService(KnowledgeBaseServiceService, {
      listDatasets(call, callback) {
        recordAuthorization(call.metadata, authorizations)
        callback(null, {
          datasets: [{
            ...Dataset.decode(new Uint8Array()),
            id: '10',
            appId: call.request.appId,
            name: 'Product docs',
            enabled: true,
            startTs: '100',
            endTs: '200',
            dailyStartSeconds: 28_800,
            dailyEndSeconds: 61_200,
            weekdaysBitmask: 65,
            tagFilters: [{ groupKey: 'region', tagIds: ['7', '9'] }],
          }],
          total: 1,
        })
      },
      retrieveChunks(call, callback) {
        recordAuthorization(call.metadata, authorizations)
        searches.push(call.request)
        callback(null, {
          chunks: [{
            chunkId: '100',
            documentId: '200',
            datasetId: '10',
            documentName: 'Refund policy',
            documentUrl: '',
            documentFileId: '',
            text: 'Refunds are available within 30 days.',
            score: 0.9,
          }],
        })
      },
    } satisfies KnowledgeBaseServiceServer)

    const port = await bindServer(server)
    const backend = new AcxGrpcBackend({
      grpcTarget: `127.0.0.1:${port}`,
      transportSecurity: 'plaintext',
      timeoutMs: 1_000,
      pageSize: 10,
      maxItems: 100,
      maxReceiveMessageBytes: 65_536,
    }, { now: () => 123 })
    const binding = {
      tenantId: TenantId('tenant-1'),
      appId: AppId('42'),
      userId: UserId('user-1'),
      channel: 'web',
    }
    const input = {
      userMetadata: { locale: 'zh-CN' },
      access: { authorization: 'Bearer delegated-token' },
    }
    const signal = new AbortController().signal

    try {
      const context = await backend.resolveTurnContext(binding, input, signal)
      expect(context).toMatchObject({
        app: { id: '42', name: 'Support', conversationMode: 'agent' },
        persona: { name: 'Xiaozhi', tone: 'Friendly' },
        knowledgeBases: [{
          id: '10',
          enabled: true,
          selectionPolicy: {
            scheduleAlternatives: [{
              startsAtUnixSeconds: '100',
              endsAtUnixSeconds: '200',
              dailyStartSecond: 28_800,
              dailyEndSecond: 61_200,
              activeWeekdays: ['monday', 'sunday'],
            }],
            requiredTagGroups: [{ groupKey: 'region', anyOfTagIds: ['7', '9'] }],
          },
        }],
        taskSops: [],
        resolvedAt: 123,
      })
      expect(context.persona).not.toHaveProperty('historyUserTurns')
      expect(context).not.toHaveProperty('revision')

      const chunks = await backend.searchKnowledge({
        query: 'refund',
        maxResults: 5,
        minScore: 0.01,
      }, {
        appId: binding.appId,
        allowedKnowledgeBaseIds: [KnowledgeBaseId('10')],
        appTimezone: 'Asia/Shanghai',
        userMetadata: input.userMetadata,
        access: input.access,
      }, signal)
      expect(chunks).toMatchObject([
        { id: '100', documentId: '200', knowledgeBaseId: '10' },
      ])
      expect(chunks[0]?.score).toBeCloseTo(0.9)
      expect(searches).toMatchObject([{
        appId: '42',
        query: 'refund',
        limit: 5,
        datasetIds: ['10'],
        userMetadata: { locale: 'zh-CN' },
        appTimezone: 'Asia/Shanghai',
      }])
      expect(searches[0]?.scoreThreshold).toBeCloseTo(0.01)
      expect(authorizations).toEqual(Array.from({ length: 4 }, () => 'Bearer delegated-token'))
    } finally {
      backend.close()
      server.forceShutdown()
    }
  })

  it('uses explicit gRPC naming and bounded defaults', () => {
    expect(Config({ grpcTarget: 'acx-studio-server:9800' })).toEqual({
      grpcTarget: 'acx-studio-server:9800',
      transportSecurity: 'plaintext',
      timeoutMs: DEFAULT_TIMEOUT_MS,
      pageSize: DEFAULT_PAGE_SIZE,
      maxItems: DEFAULT_MAX_ITEMS,
      maxReceiveMessageBytes: DEFAULT_MAX_RECEIVE_MESSAGE_BYTES,
    })
    expect(() => Config({ grpcTarget: 'http://acx-studio-server:9800' })).toThrow(
      /DNS hostname and port/u,
    )
    expect(() => new AcxGrpcBackend({
      grpcTarget: 'http://acx-studio-server:9800',
      transportSecurity: 'plaintext',
      timeoutMs: 1_000,
      pageSize: 10,
      maxItems: 100,
      maxReceiveMessageBytes: 65_536,
    })).toThrow(/DNS hostname and port/u)
    expect(() => Config({ grpcTarget: 'acx-studio-server:9800', pageSize: 101 })).toThrow()
  })

  it.each([
    [status.UNAUTHENTICATED, 'KNOWLEDGE_ACCESS_DENIED'],
    [status.PERMISSION_DENIED, 'KNOWLEDGE_ACCESS_DENIED'],
    [status.UNAVAILABLE, 'KNOWLEDGE_BACKEND_FAILURE'],
    [status.DEADLINE_EXCEEDED, 'KNOWLEDGE_BACKEND_FAILURE'],
    [status.INTERNAL, 'KNOWLEDGE_BACKEND_FAILURE'],
  ] as const)('classifies retrieval status %s without exposing remote error data', async (code, expectedCode) => {
    const clients = createMockClients()
    clients.retrieveChunks.mockImplementation((_request, _metadata, _options, callback) => {
      callback(remoteError(code), { chunks: [] })
      return mockUnaryCall()
    })
    const backend = mockBackend(clients)
    try {
      const result = backend.searchKnowledge(
        { query: 'refund', maxResults: 5, minScore: 0 },
        {
          appId: AppId('42'),
          allowedKnowledgeBaseIds: [KnowledgeBaseId('10')],
          userMetadata: {},
          access: { authorization: `Bearer ${TEST_TOKEN}` },
        },
        new AbortController().signal,
      )
      await expect(result).rejects.toMatchObject({ name: 'KnowledgeError', code: expectedCode })
      await expect(result).rejects.toSatisfy((error: Error) => {
        expectSanitizedErrorChain(error)
        if (expectedCode === 'KNOWLEDGE_BACKEND_FAILURE') {
          expect(error.cause).toMatchObject({ name: 'AcxBackendGrpcError', statusCode: code })
        } else {
          expect(error.cause).toBeUndefined()
        }
        return true
      })
      expect(clients.retrieveChunks).toHaveBeenCalledOnce()
    } finally {
      backend.close()
    }
  })

  it.each([status.UNAUTHENTICATED, status.PERMISSION_DENIED])(
    'retains sanitized status %s when resolving turn context',
    async (code) => {
      const clients = createMockClients()
      clients.getApp.mockImplementation((_request, _metadata, _options, callback) => {
        callback(remoteError(code), App.decode(new Uint8Array()))
        return mockUnaryCall()
      })
      const backend = mockBackend(clients)
      try {
        const result = backend.resolveTurnContext(
          mockBinding(),
          { userMetadata: {}, access: { authorization: `Bearer ${TEST_TOKEN}` } },
          new AbortController().signal,
        )
        await expect(result).rejects.toMatchObject({ name: 'AcxBackendGrpcError', statusCode: code })
        await expect(result).rejects.toSatisfy((error: Error) => {
          expectSanitizedErrorChain(error)
          expect(error.cause).toBeUndefined()
          return true
        })
      } finally {
        backend.close()
      }
    },
  )

  it.each([
    undefined,
    '',
    'Basic token',
    'Bearer token another',
    'Bearer token,other',
    `Bearer ${TEST_TOKEN}\u0000`,
    `Bearer ${TEST_TOKEN}签名`,
    `Bearer ${TEST_TOKEN}K`,
    `Bearer ${TEST_TOKEN}ſ`,
    'Bearer token=other',
  ])(
    'rejects local authorization %s before calling any RPC',
    async (authorization) => {
      const clients = createMockClients()
      const backend = mockBackend(clients)
      try {
        const contextResult = backend.resolveTurnContext(
          mockBinding(),
          { userMetadata: {}, ...(authorization === undefined ? {} : { access: { authorization } }) },
          new AbortController().signal,
        )
        await expect(contextResult).rejects.toMatchObject({ code: 'KNOWLEDGE_ACCESS_DENIED' })
        await expect(contextResult).rejects.toSatisfy((error: Error) => {
          expectSanitizedErrorChain(error)
          expect(error.cause).toBeUndefined()
          return true
        })
        if (authorization !== undefined) {
          const searchResult = backend.searchKnowledge(
            { query: 'refund', maxResults: 5, minScore: 0 },
            {
              appId: AppId('42'),
              allowedKnowledgeBaseIds: [KnowledgeBaseId('10')],
              userMetadata: {},
              access: { authorization },
            },
            new AbortController().signal,
          )
          await expect(searchResult).rejects.toMatchObject({ code: 'KNOWLEDGE_ACCESS_DENIED' })
          await expect(searchResult).rejects.toSatisfy((error: Error) => {
            expectSanitizedErrorChain(error)
            expect(error.cause).toBeUndefined()
            return true
          })
        }
        expect(clients.getApp).not.toHaveBeenCalled()
        expect(clients.getPersona).not.toHaveBeenCalled()
        expect(clients.listDatasets).not.toHaveBeenCalled()
        expect(clients.retrieveChunks).not.toHaveBeenCalled()
      } finally {
        backend.close()
      }
    },
  )

  it.each(['Bearer AZaz09-._~+/==', 'bEaReR  AZaz09-._~+/'])(
    'forwards valid ASCII bearer authorization %s',
    async (authorization) => {
      const clients = createMockClients()
      const backend = mockBackend(clients)
      try {
        await expect(backend.searchKnowledge(
          { query: 'refund', maxResults: 5, minScore: 0 },
          {
            appId: AppId('42'),
            allowedKnowledgeBaseIds: [KnowledgeBaseId('10')],
            userMetadata: {},
            access: { authorization },
          },
          new AbortController().signal,
        )).resolves.toEqual([])
        expect(clients.retrieveChunks.mock.calls[0]?.[1].get('authorization')).toEqual([authorization])
      } finally {
        backend.close()
      }
    },
  )

  it('discards raw causes when an injected RPC client throws synchronously', async () => {
    const clients = createMockClients()
    const fail = (): never => { throw remoteError(status.INTERNAL) }
    clients.getApp.mockImplementation(fail)
    clients.retrieveChunks.mockImplementation(fail)
    const backend = mockBackend(clients)
    try {
      const contextResult = backend.resolveTurnContext(
        mockBinding(),
        { userMetadata: {}, access: { authorization: `Bearer ${TEST_TOKEN}` } },
        new AbortController().signal,
      )
      await expect(contextResult).rejects.toMatchObject({ name: 'AcxBackendGrpcError' })
      await expect(contextResult).rejects.toSatisfy((error: Error) => {
        expectSanitizedErrorChain(error)
        expect(error.cause).toBeUndefined()
        return true
      })
      const searchResult = backend.searchKnowledge(
        { query: 'refund', maxResults: 5, minScore: 0 },
        {
          appId: AppId('42'),
          allowedKnowledgeBaseIds: [KnowledgeBaseId('10')],
          userMetadata: {},
          access: { authorization: `Bearer ${TEST_TOKEN}` },
        },
        new AbortController().signal,
      )
      await expect(searchResult).rejects.toMatchObject({
        code: 'KNOWLEDGE_BACKEND_FAILURE', cause: { name: 'AcxBackendGrpcError' },
      })
      await expect(searchResult).rejects.toSatisfy((error: Error) => {
        expectSanitizedErrorChain(error)
        expect(error.cause).not.toHaveProperty('cause')
        return true
      })
    } finally {
      backend.close()
    }
  })

  it('returns no chunks for an empty allowlist without calling retrieval', async () => {
    const clients = createMockClients()
    const backend = mockBackend(clients)
    try {
      await expect(backend.searchKnowledge(
        { query: 'refund', maxResults: 5, minScore: 0 },
        { appId: AppId('42'), allowedKnowledgeBaseIds: [], userMetadata: {}, access: { authorization: '' } },
        new AbortController().signal,
      )).resolves.toEqual([])
      expect(clients.retrieveChunks).not.toHaveBeenCalled()
    } finally {
      backend.close()
    }
  })

  it('rejects pre-cancelled operations without starting any RPC', async () => {
    const clients = createMockClients()
    const backend = mockBackend(clients)
    const controller = new AbortController()
    const reason = new Error('caller cancelled')
    controller.abort(reason)
    try {
      await expect(backend.resolveTurnContext(mockBinding(), mockInput(), controller.signal)).rejects.toBe(reason)
      await expect(backend.searchKnowledge(
        { query: 'refund', maxResults: 5, minScore: 0 }, mockSearchContext(), controller.signal,
      )).rejects.toMatchObject({ code: 'KNOWLEDGE_BACKEND_FAILURE', cause: reason })
      expect(clients.getApp).not.toHaveBeenCalled()
      expect(clients.getPersona).not.toHaveBeenCalled()
      expect(clients.listDatasets).not.toHaveBeenCalled()
      expect(clients.retrieveChunks).not.toHaveBeenCalled()
    } finally {
      backend.close()
    }
  })

  it('cancels all pending context RPCs and ignores their late callbacks', async () => {
    const clients = createMockClients()
    const calls = [mockUnaryCall(), mockUnaryCall(), mockUnaryCall()]
    clients.getApp.mockImplementation(() => calls[0]!)
    clients.getPersona.mockImplementation(() => calls[1]!)
    clients.listDatasets.mockImplementation(() => calls[2]!)
    const backend = mockBackend(clients)
    const controller = new AbortController()
    const addListener = vi.spyOn(controller.signal, 'addEventListener')
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener')
    const reason = new Error('caller cancelled')
    try {
      const resolving = backend.resolveTurnContext(mockBinding(), mockInput(), controller.signal)
      const rejected = expect(resolving).rejects.toBe(reason)
      controller.abort(reason)
      await rejected
      for (const call of calls) expect(call.cancel).toHaveBeenCalledOnce()
      expect(removeListener).toHaveBeenCalledWith('abort', addListener.mock.calls[0]?.[1])

      clients.getApp.mock.calls[0]![3](null, App.decode(new Uint8Array()))
      clients.getPersona.mock.calls[0]![3](null, Persona.decode(new Uint8Array()))
      clients.listDatasets.mock.calls[0]![3](null, { datasets: [mockDataset('10')], total: 2 })
      await expect(resolving).rejects.toBe(reason)
      expect(clients.listDatasets).toHaveBeenCalledOnce()
    } finally {
      addListener.mockRestore()
      removeListener.mockRestore()
      backend.close()
    }
  })

  it('cancels an in-flight search without admitting a late successful response', async () => {
    const clients = createMockClients()
    const call = mockUnaryCall()
    clients.retrieveChunks.mockImplementation(() => call)
    const backend = mockBackend(clients)
    const controller = new AbortController()
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener')
    const reason = new Error('caller cancelled')
    try {
      const searching = backend.searchKnowledge(
        { query: 'refund', maxResults: 5, minScore: 0 }, mockSearchContext(), controller.signal,
      )
      const rejected = expect(searching).rejects.toMatchObject({ code: 'KNOWLEDGE_BACKEND_FAILURE', cause: reason })
      controller.abort(reason)
      await rejected
      expect(call.cancel).toHaveBeenCalledOnce()
      expect(removeListener).toHaveBeenCalledOnce()
      clients.retrieveChunks.mock.calls[0]![3](null, { chunks: [mockChunk()] })
      await expect(searching).rejects.toMatchObject({ code: 'KNOWLEDGE_BACKEND_FAILURE', cause: reason })
      expect(clients.retrieveChunks).toHaveBeenCalledOnce()
    } finally {
      removeListener.mockRestore()
      backend.close()
    }
  })

  it('cancels sibling RPCs when one context request fails', async () => {
    const clients = createMockClients()
    const calls = [mockUnaryCall(), mockUnaryCall(), mockUnaryCall()]
    clients.getApp.mockImplementation(() => calls[0]!)
    clients.getPersona.mockImplementation(() => calls[1]!)
    clients.listDatasets.mockImplementation(() => calls[2]!)
    const backend = mockBackend(clients)
    const controller = new AbortController()
    try {
      const resolving = backend.resolveTurnContext(mockBinding(), mockInput(), controller.signal)
      const rejected = expect(resolving).rejects.toMatchObject({ name: 'AcxBackendGrpcError', statusCode: status.UNAVAILABLE })
      clients.getApp.mock.calls[0]![3](remoteError(status.UNAVAILABLE), App.decode(new Uint8Array()))
      await rejected
      expect(calls[0]!.cancel).not.toHaveBeenCalled()
      expect(calls[1]!.cancel).toHaveBeenCalledOnce()
      expect(calls[2]!.cancel).toHaveBeenCalledOnce()
      expect(controller.signal.aborted).toBe(false)
      clients.getPersona.mock.calls[0]![3](null, Persona.decode(new Uint8Array()))
      clients.listDatasets.mock.calls[0]![3](null, { datasets: [mockDataset('10')], total: 2 })
      await expect(resolving).rejects.toMatchObject({ statusCode: status.UNAVAILABLE })
      expect(clients.listDatasets).toHaveBeenCalledOnce()
    } finally {
      backend.close()
    }
  })

  it('advances page offsets and gives each RPC its own deadline', async () => {
    const clients = createMockClients()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const backend = mockBackend(clients, { timeoutMs: 250, pageSize: 1, maxItems: 2 })
    clients.listDatasets.mockImplementation((request, _metadata, _options, callback) => {
      callback(null, { datasets: [mockDataset(String(10 + request.offset))], total: 2 })
      clock.mockReturnValue(1_400)
      return mockUnaryCall()
    })
    try {
      const context = await backend.resolveTurnContext(mockBinding(), mockInput(), new AbortController().signal)
      expect(context.knowledgeBases.map(dataset => dataset.id)).toEqual(['10', '11'])
      expect(clients.listDatasets.mock.calls.map(([request]) => ({ offset: request.offset, size: request.size })))
        .toEqual([{ offset: 0, size: 1 }, { offset: 1, size: 1 }])
      expect(clients.getApp.mock.calls[0]![2].deadline).toEqual(new Date(1_250))
      expect(clients.getPersona.mock.calls[0]![2].deadline).toEqual(new Date(1_250))
      expect(clients.listDatasets.mock.calls.map(([, , options]) => options.deadline))
        .toEqual([new Date(1_250), new Date(1_650)])
    } finally {
      clock.mockRestore()
      backend.close()
    }
  })

  it.each([
    { name: 'changed total', pages: [{ datasets: [mockDataset('10')], total: 2 }, { datasets: [mockDataset('11')], total: 3 }], message: /total changed/u },
    { name: 'early empty page', pages: [{ datasets: [mockDataset('10')], total: 2 }, { datasets: [], total: 2 }], message: /ended before reported total/u },
    { name: 'duplicate IDs', pages: [{ datasets: [mockDataset('10')], total: 2 }, { datasets: [mockDataset('10')], total: 2 }], message: /duplicate id/u },
    { name: 'oversized page', pages: [{ datasets: [mockDataset('10'), mockDataset('11')], total: 2 }], message: /page exceeds/u },
    { name: 'total above maxItems', pages: [{ datasets: [mockDataset('10')], total: 3 }], message: /total exceeds maxItems/u },
  ])('rejects $name instead of admitting a partial catalog', async ({ pages, message }) => {
    const clients = createMockClients()
    let pageIndex = 0
    clients.listDatasets.mockImplementation((_request, _metadata, _options, callback) => {
      const page = pages[pageIndex++]
      if (page === undefined) throw new Error('unexpected extra page')
      callback(null, page)
      return mockUnaryCall()
    })
    const backend = mockBackend(clients, { pageSize: 1, maxItems: 2 })
    try {
      await expect(backend.resolveTurnContext(mockBinding(), mockInput(), new AbortController().signal))
        .rejects.toThrow(message)
      expect(clients.listDatasets).toHaveBeenCalledTimes(pages.length)
    } finally {
      backend.close()
    }
  })

  it.each(['App', 'Persona', 'dataset'] as const)('rejects a %s belonging to another App', async (subject) => {
    const clients = createMockClients()
    if (subject === 'App') clients.getApp.mockImplementation((_request, _metadata, _options, callback) => {
      callback(null, { ...App.decode(new Uint8Array()), id: '43', name: 'Other App', status: 1 })
      return mockUnaryCall()
    })
    if (subject === 'Persona') clients.getPersona.mockImplementation((_request, _metadata, _options, callback) => {
      callback(null, { ...Persona.decode(new Uint8Array()), appId: '43' })
      return mockUnaryCall()
    })
    if (subject === 'dataset') clients.listDatasets.mockImplementation((_request, _metadata, _options, callback) => {
      callback(null, { datasets: [{ ...mockDataset('10'), appId: '43' }], total: 1 })
      return mockUnaryCall()
    })
    const backend = mockBackend(clients)
    try {
      await expect(backend.resolveTurnContext(mockBinding(), mockInput(), new AbortController().signal))
        .rejects.toThrow(/does not match binding\.appId/u)
    } finally {
      backend.close()
    }
  })

  it.each([
    { name: 'out-of-scope dataset', chunks: [{ ...mockChunk(), datasetId: '11' }], maxResults: 2, code: 'KNOWLEDGE_SCOPE_VIOLATION' },
    { name: 'duplicate chunk IDs', chunks: [mockChunk(), mockChunk()], maxResults: 2, code: 'KNOWLEDGE_INVALID_RESPONSE' },
    { name: 'too many chunks', chunks: [mockChunk(), { ...mockChunk(), chunkId: '101' }], maxResults: 1, code: 'KNOWLEDGE_INVALID_RESPONSE' },
    { name: 'non-finite score', chunks: [{ ...mockChunk(), score: Number.NaN }], maxResults: 2, code: 'KNOWLEDGE_INVALID_RESPONSE' },
  ])('rejects retrieval with $name as a whole', async ({ chunks, maxResults, code }) => {
    const clients = createMockClients()
    clients.retrieveChunks.mockImplementation((_request, _metadata, _options, callback) => {
      callback(null, { chunks })
      return mockUnaryCall()
    })
    const backend = mockBackend(clients)
    try {
      await expect(backend.searchKnowledge(
        { query: 'refund', maxResults, minScore: 0.5 }, mockSearchContext(), new AbortController().signal,
      )).rejects.toMatchObject({ code })
      expect(clients.retrieveChunks).toHaveBeenCalledOnce()
    } finally {
      backend.close()
    }
  })
})

function remoteError(code: status): ServiceError {
  const metadata = new Metadata()
  metadata.set('authorization', `Bearer ${TEST_TOKEN}`)
  metadata.set('private-diagnostic', REMOTE_METADATA)
  return Object.assign(new Error(`${REMOTE_DETAILS}: ${TEST_TOKEN}`), {
    code,
    details: REMOTE_DETAILS,
    metadata,
  })
}

function expectSanitizedErrorChain(error: Error): void {
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    expect(current.message).not.toContain(TEST_TOKEN)
    expect(current.message).not.toContain(REMOTE_DETAILS)
    expect(current.message).not.toContain(REMOTE_METADATA)
    expect(current).not.toHaveProperty('metadata')
    expect(current).not.toHaveProperty('details')
    expect(current.cause === undefined || current.cause instanceof Error).toBe(true)
  }
}

function mockBinding() {
  return { tenantId: TenantId('tenant-1'), appId: AppId('42'), userId: UserId('user-1'), channel: 'web' }
}

function mockInput() {
  return { userMetadata: {}, access: { authorization: `Bearer ${TEST_TOKEN}` } }
}

function mockSearchContext() {
  return { ...mockInput(), appId: AppId('42'), allowedKnowledgeBaseIds: [KnowledgeBaseId('10')] }
}

function mockDataset(id: string): Dataset {
  return { ...Dataset.decode(new Uint8Array()), id, appId: '42', name: 'Product docs', enabled: true }
}

function mockChunk() {
  return {
    chunkId: '100', documentId: '200', datasetId: '10', documentName: 'Refund policy',
    documentUrl: '', documentFileId: '', text: 'Refunds are available.', score: 0.9,
  }
}

function mockUnaryCall(): ClientUnaryCall {
  return Object.assign(new EventEmitter(), {
    cancel: vi.fn(),
    getPeer: () => 'mock',
    getAuthContext: () => null,
  })
}

function createMockClients() {
  return {
    getApp: vi.fn<AcxGrpcClients['getApp']>((request, _metadata, _options, callback) => {
      callback(null, {
        ...App.decode(new Uint8Array()),
        id: request.id,
        name: 'Support',
        status: 1,
        conversationMode: AppConversationMode.APP_CONVERSATION_MODE_AGENT,
      })
      return mockUnaryCall()
    }),
    getPersona: vi.fn<AcxGrpcClients['getPersona']>((request, _metadata, _options, callback) => {
      callback(null, { ...Persona.decode(new Uint8Array()), id: '5', appId: request.appId })
      return mockUnaryCall()
    }),
    listDatasets: vi.fn<AcxGrpcClients['listDatasets']>((_request, _metadata, _options, callback) => {
      callback(null, { datasets: [], total: 0 })
      return mockUnaryCall()
    }),
    retrieveChunks: vi.fn<AcxGrpcClients['retrieveChunks']>((_request, _metadata, _options, callback) => {
      callback(null, { chunks: [] })
      return mockUnaryCall()
    }),
    close: vi.fn(),
  } satisfies AcxGrpcClients
}

function mockBackend(clients: AcxGrpcClients, options: Partial<AcxGrpcBackendOptions> = {}): AcxGrpcBackend {
  return new AcxGrpcBackend({
    grpcTarget: 'mock:9800',
    transportSecurity: 'plaintext',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    pageSize: DEFAULT_PAGE_SIZE,
    maxItems: DEFAULT_MAX_ITEMS,
    maxReceiveMessageBytes: DEFAULT_MAX_RECEIVE_MESSAGE_BYTES,
    ...options,
  }, { clients })
}

function recordAuthorization(metadata: Metadata, values: string[]): void {
  values.push(String(metadata.get('authorization')[0]))
}

function bindServer(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (error, port) => {
      if (error === null) resolve(port)
      else reject(error)
    })
  })
}
