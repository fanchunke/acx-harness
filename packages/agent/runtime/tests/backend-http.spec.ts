import { describe, expect, it, vi } from 'vitest'
import {
  AppId,
  KnowledgeBaseId,
  TenantId,
  UserId,
} from '../src/index.js'
import {
  AcxHttpBackend,
  Config,
  DEFAULT_MAX_ITEMS,
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_PAGE_SIZE,
  DEFAULT_TIMEOUT_MS,
} from '../src/backend-http.js'

describe('AcxHttpBackend', () => {
  it('loads App, Persona, datasets and knowledge without reading Intent records', async () => {
    const paths: string[] = []
    const fetchImplementation: typeof globalThis.fetch = vi.fn(async (input) => {
      const path = new URL(String(input)).pathname
      paths.push(path)
      if (path === '/laiye.acx.studio.v1.AppService/GetApp') {
        return Response.json({
          id: '42',
          name: 'Support',
          status: 1,
          timezone: 'Asia/Shanghai',
          conversation_mode: 'APP_CONVERSATION_MODE_AGENT',
        })
      }
      if (path === '/laiye.acx.studio.v1.PersonaService/GetPersona') {
        return Response.json({
          id: '5',
          app_id: '42',
          name: 'Xiaozhi',
          tone: 'Friendly',
          responsibilities: 'Answer product questions.',
        })
      }
      if (path === '/laiye.acx.studio.v1.KnowledgeBaseService/ListDatasets') {
        return Response.json({
          datasets: [{ id: '10', app_id: '42', name: 'Product docs', enabled: true }],
          total: 1,
        })
      }
      if (path === '/laiye.acx.studio.v1.KnowledgeBaseService/RetrieveChunks') {
        return Response.json({
          chunks: [{
            chunk_id: '100',
            document_id: '200',
            dataset_id: '10',
            text: 'Refunds are available within 30 days.',
            score: 0.9,
          }],
        })
      }
      throw new Error(`unexpected path ${path}`)
    })
    const backend = new AcxHttpBackend({
      backendBaseUrl: 'https://backend.example.test/',
      timeoutMs: 1_000,
      pageSize: 10,
      maxItems: 100,
      maxResponseBytes: 65_536,
    }, { fetch: fetchImplementation, now: () => 123 })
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

    const context = await backend.resolveTurnContext(binding, input, signal)
    expect(context).toMatchObject({
      app: { id: '42', name: 'Support', conversationMode: 'agent' },
      persona: { name: 'Xiaozhi', tone: 'Friendly' },
      knowledgeBases: [{ id: '10', enabled: true }],
      taskSops: [],
      resolvedAt: 123,
    })
    expect(context).not.toHaveProperty('revision')
    expect(paths.some(path => path.includes('Intent'))).toBe(false)

    await expect(backend.searchKnowledge({
      query: 'refund',
      maxResults: 5,
      minScore: 0.01,
    }, {
      appId: binding.appId,
      allowedKnowledgeBaseIds: [KnowledgeBaseId('10')],
      appTimezone: 'Asia/Shanghai',
      userMetadata: input.userMetadata,
      access: input.access,
    }, signal)).resolves.toMatchObject([
      { id: '100', documentId: '200', knowledgeBaseId: '10', score: 0.9 },
    ])
  })

  it('uses explicit backend naming and bounded defaults', () => {
    expect(Config({ backendBaseUrl: 'http://acx-backend:8080' })).toEqual({
      backendBaseUrl: 'http://acx-backend:8080',
      timeoutMs: DEFAULT_TIMEOUT_MS,
      pageSize: DEFAULT_PAGE_SIZE,
      maxItems: DEFAULT_MAX_ITEMS,
      maxResponseBytes: DEFAULT_MAX_RESPONSE_BYTES,
    })
    expect(() => Config({ backendBaseUrl: 'http://acx-backend:8080', pageSize: 101 })).toThrow()
  })
})
