import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import * as Runtime from '../src/index.js'

const binding = Object.freeze({
  tenantId: Runtime.TenantId('tenant-1'),
  appId: Runtime.AppId('42'),
  userId: Runtime.UserId('user-1'),
  channel: 'web',
})

function turnContext(name: string): Runtime.AcxTurnContext {
  return Object.freeze({
    app: Object.freeze({
      id: binding.appId,
      tenantId: binding.tenantId,
      name,
      conversationMode: 'agent',
    }),
    persona: Object.freeze({ name: 'Xiaozhi', tone: 'Friendly' }),
    knowledgeBases: Object.freeze([
      Object.freeze({ id: Runtime.KnowledgeBaseId('10'), name: 'Docs', enabled: true }),
    ]),
    taskSops: Object.freeze([
      Object.freeze({
        id: Runtime.TaskSopId('20'),
        name: 'Refund',
        whenToUse: 'The customer asks for a refund.',
        instructions: 'Verify the order first.',
        enabled: true,
        actions: Object.freeze([]),
        knowledgeBaseIds: Object.freeze([Runtime.KnowledgeBaseId('10')]),
      }),
    ]),
    resolvedAt: 1,
  })
}

async function harness(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin({ name: Runtime.name, inject: Runtime.inject, apply: Runtime.apply })
  return ctx
}

describe('AcxAgentRuntime', () => {
  it('publishes backend readiness as a lifecycle-managed Cordis dependency', async () => {
    const ctx = await harness()
    const backend: Runtime.AcxAgentBackend = {
      resolveTurnContext: async () => turnContext('Support'),
      searchKnowledge: async () => Object.freeze([]),
    }
    let consumerActive = false
    const consumer = ctx.plugin({
      name: 'acx-agent-backend-consumer',
      inject: ['acxAgentRuntime', 'acxAgentBackend'],
      apply(consumerCtx) {
        expect(consumerCtx.acxAgentBackend).toBe(backend)
        expect(consumerCtx.acxAgentRuntime.hasBackend).toBe(true)
        consumerActive = true
        return () => { consumerActive = false }
      },
    })
    expect(consumerActive).toBe(false)

    const provider = ctx.plugin({
      name: 'acx-agent-backend-provider',
      inject: ['acxAgentRuntime'],
      apply(providerCtx) {
        providerCtx.acxAgentRuntime.registerBackend(backend)
      },
    })
    await provider
    await consumer

    expect(consumerActive).toBe(true)
    await provider.dispose()
    expect(consumerActive).toBe(false)
    expect(ctx.acxAgentRuntime.hasBackend).toBe(false)
  })

  it('owns one effect-scoped backend and fails loudly on duplicates', async () => {
    const ctx = await harness()
    const backend: Runtime.AcxAgentBackend = {
      resolveTurnContext: async () => turnContext('Support'),
      searchKnowledge: async () => Object.freeze([]),
    }
    const dispose = ctx.acxAgentRuntime.registerBackend(backend)

    expect(ctx.acxAgentRuntime.hasBackend).toBe(true)
    expect(() => ctx.acxAgentRuntime.registerBackend(backend)).toThrow(/already registered/)

    dispose()
    expect(ctx.acxAgentRuntime.hasBackend).toBe(false)
  })

  it('resolves once per turn, immediately refreshes the next turn, and carries no revision', async () => {
    const ctx = await harness()
    const resolveTurnContext = vi.fn()
      .mockResolvedValueOnce(turnContext('First'))
      .mockResolvedValueOnce(turnContext('Second'))
    ctx.acxAgentRuntime.registerBackend({
      resolveTurnContext,
      searchKnowledge: async () => Object.freeze([]),
    })
    const signal = new AbortController().signal
    const sessionId = SessionId('runtime-refresh')
    await ctx.acxAgentRuntime.createSetup({ binding, sessionId, signal, surface: 'http' })(ctx)
    const agent = {
      id: sessionId,
      session: {} as Agent['session'],
      status: 'running',
    } as Agent
    const events = agentEvents(ctx, agent)
    const enter = async () => ({ kind: 'enter' as const, messages: [] })
    ctx.acxAgentRuntime.bindTurnInput(agent, 1, {
      userMetadata: { locale: 'zh-CN' },
      access: { authorization: 'Bearer delegated-token' },
    })

    await events.waterfall('agent/pre-step', { messages: [], turn: 1, step: 1, signal }, enter)
    await events.waterfall('agent/pre-step', { messages: [], turn: 1, step: 2, signal }, enter)

    expect(resolveTurnContext).toHaveBeenCalledOnce()
    expect(resolveTurnContext).toHaveBeenCalledWith(binding, {
      userMetadata: { locale: 'zh-CN' },
      access: { authorization: 'Bearer delegated-token' },
    }, signal)
    expect(ctx.acxAgentRuntime.turnContextFor(agent, 1)?.app.name).toBe('First')
    expect(ctx.acxAgentRuntime.turnContextFor(agent, 1)).not.toHaveProperty('revision')

    await events.waterfall('agent/pre-step', { messages: [], turn: 2, step: 1, signal }, enter)

    expect(resolveTurnContext).toHaveBeenCalledTimes(2)
    expect(ctx.acxAgentRuntime.turnContextFor(agent, 1)).toBeUndefined()
    expect(ctx.acxAgentRuntime.turnContextFor(agent, 2)?.app.name).toBe('Second')

    ctx.emit('session/event', agent.session, {
      type: 'turn/end',
      data: { turn: 2, reason: { kind: 'completed' } },
    } as SessionEvent)
    expect(ctx.acxAgentRuntime.currentTurnFor(agent)).toBeUndefined()
  })

  it('short-circuits an empty knowledge allowlist and rejects out-of-scope chunks', async () => {
    const ctx = await harness()
    const searchKnowledge = vi.fn(async () => Object.freeze([Object.freeze({
      id: Runtime.KnowledgeChunkId('100'),
      documentId: Runtime.KnowledgeDocumentId('200'),
      knowledgeBaseId: Runtime.KnowledgeBaseId('11'),
      documentName: 'Other',
      documentUrl: '',
      documentFileId: '',
      text: 'outside',
      score: 0.9,
    })]))
    ctx.acxAgentRuntime.registerBackend({
      resolveTurnContext: async () => turnContext('Support'),
      searchKnowledge,
    })
    const request = { query: 'refund', maxResults: 5, minScore: 0.01 }
    const access = { authorization: 'Bearer token' }
    const signal = new AbortController().signal

    await expect(ctx.acxAgentRuntime.searchKnowledge(request, {
      appId: binding.appId,
      allowedKnowledgeBaseIds: [],
      userMetadata: {},
      access,
    }, signal)).resolves.toEqual([])
    expect(searchKnowledge).not.toHaveBeenCalled()

    await expect(ctx.acxAgentRuntime.searchKnowledge(request, {
      appId: binding.appId,
      allowedKnowledgeBaseIds: [Runtime.KnowledgeBaseId('10')],
      userMetadata: {},
      access,
    }, signal)).rejects.toMatchObject({ code: 'KNOWLEDGE_SCOPE_VIOLATION' })
  })
})
