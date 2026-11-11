import { Context } from '@deepseek-ai/cordis'
import { agentEvents, assembleContextFor, type Agent } from '@deepseek-ai/dsh-agent'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SystemPrompt, renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { describe, expect, it, vi } from 'vitest'
import * as Runtime from '../src/index.js'
import * as AgentContribution from '../src/agent.js'
import { ACX_CUSTOMER_SUPPORT_PERSONA, ACX_CUSTOMER_SUPPORT_SECTION } from '../src/persona.js'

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
  new SystemPrompt(ctx, { includeHarnessIdentity: false })
  ctx.systemPrompt.section({
    name: ACX_CUSTOMER_SUPPORT_SECTION,
    order: 0,
    text: ACX_CUSTOMER_SUPPORT_PERSONA,
  })
  return ctx
}

async function scopedAgent(ctx: Context, id: string): Promise<Agent> {
  const sessionId = SessionId(id)
  const agent = { id: sessionId, session: {} as Agent['session'], status: 'running' } as Agent
  const scope = createScope(ctx, agent)
  await ctx.acxAgentRuntime.createSetup({
    binding,
    sessionId,
    surface: 'http',
    signal: new AbortController().signal,
  })(scope.ctx)
  return agent
}

function bindTurn(ctx: Context, agent: Agent, turn: number): () => void {
  return ctx.acxAgentRuntime.bindTurnInput(agent, turn, {
    userMetadata: { locale: 'zh-CN' },
    access: { authorization: 'Bearer delegated-token' },
  })
}

describe('AcxAgentRuntime', () => {
  it('resolves Persona before SOP assembly and applies a committed task on the next assembly', async () => {
    const ctx = new Context()
    await ctx.plugin({ name: Runtime.name, inject: Runtime.inject, apply: Runtime.apply })
    new SystemPrompt(ctx, { includeHarnessIdentity: false })
    const tools = new Map<string, ToolDefinition>()
    ctx.provide('tools', {
      guard: vi.fn(() => () => {}),
      register(definition: ToolDefinition) {
        tools.set(definition.name, definition)
        return () => { tools.delete(definition.name) }
      },
    })
    const base = turnContext('SOP context')
    const configured = { ...base, taskSops: base.taskSops.map(task => ({
      ...task, instructions: 'Explain {{order_number}} literally before requesting clarification.',
    })) }
    const resolveTurnContext = vi.fn(async () => configured)
    ctx.acxAgentRuntime.registerBackend({ resolveTurnContext, searchKnowledge: async () => [] })
    await ctx.plugin(AgentContribution, { knowledgeSearchEnabled: true, taskSopEnabled: true })
    const agent = await scopedAgent(ctx, 'sop-assembly-order')
    bindTurn(ctx, agent, 1)
    const signal = new AbortController().signal
    const first = await ctx.systemPrompt.assemble(assembleContextFor(agent, signal))
    expect(renderPrompt(first)).toContain('Your display name is Xiaozhi.')
    expect(renderPrompt(first)).not.toContain('Explain {{order_number}}')
    await agentEvents(ctx, agent).waterfall('agent/request', { turn: 1, step: 1, signal },
      async () => ({ provider: 'fixture', model: 'fixture' }))
    const callId = ToolCallId('activate-task')
    ctx.emit('session/event', agent.session, {
      type: 'tool/call', seq: 10, time: 0,
      data: { turn: 1, step: 1, callId, name: AgentContribution.TASK_ACTIVATE_TOOL_NAME, arguments: '{"taskId":"20"}' },
    })
    const tool = tools.get(AgentContribution.TASK_ACTIVATE_TOOL_NAME)!
    const args = { taskId: '20' }
    const value = await tool.execute(args, { agent, signal, callId } as ToolRunContext) as { token: number; taskId: string | null }
    ctx.emit('session/event', agent.session, {
      type: 'tool/result', seq: 11, time: 0, surfaceOp: 'append', sourceEventSeqs: [10],
      data: {
        turn: 1, step: 1,
        message: createToolResultMessage({ callId, isError: false, content: [{ type: 'text', text: 'Task selection accepted.' }] }),
        meta: tool.output.presentationMeta!(args, value),
      },
    })
    expect(renderPrompt(first)).not.toContain('Explain {{order_number}}')
    const second = await ctx.systemPrompt.assemble(assembleContextFor(agent, signal))
    expect(renderPrompt(second)).toContain('Explain {{order_number}} literally')
    expect(renderPrompt(second)).toContain('Your display name is Xiaozhi.')
    expect(JSON.stringify(second)).not.toContain('delegated-token')
    expect(resolveTurnContext).toHaveBeenCalledOnce()
  })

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
    }, expect.any(AbortSignal))
    expect(ctx.acxAgentRuntime.turnContextFor(agent, 1)?.app.name).toBe('First')
    expect(ctx.acxAgentRuntime.turnContextFor(agent, 1)).not.toHaveProperty('revision')

    ctx.emit('session/event', agent.session, {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'completed' } },
    } as SessionEvent)
    bindTurn(ctx, agent, 2)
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

  it('uses the current Persona before pre-step and keeps literal template braces', async () => {
    const ctx = await harness()
    const configured = { ...turnContext('Support'), persona: {
      name: 'First agent',
      responsibilities: 'Explain {{order_number}} without replacing the placeholder.',
    } }
    const resolveTurnContext = vi.fn(async () => configured)
    ctx.acxAgentRuntime.registerBackend({ resolveTurnContext, searchKnowledge: async () => [] })
    const agent = await scopedAgent(ctx, 'persona-first-step')
    bindTurn(ctx, agent, 1)
    const signal = new AbortController().signal

    const first = await ctx.systemPrompt.assemble(assembleContextFor(agent, signal))
    const second = await ctx.systemPrompt.assemble(assembleContextFor(agent, signal))

    expect(renderPrompt(first)).toContain('Your display name is First agent.')
    expect(renderPrompt(first)).toContain('{{order_number}}')
    expect(renderPrompt(second)).toBe(renderPrompt(first))
    expect(JSON.stringify(first)).not.toContain('delegated-token')
    expect(resolveTurnContext).toHaveBeenCalledOnce()
    expect(ctx.acxAgentRuntime.currentTurnFor(agent)?.context).toBe(configured)
  })

  it('does not fetch or apply a bound turn Persona in diagnostic assemblies', async () => {
    const ctx = await harness()
    const resolveTurnContext = vi.fn(async () => turnContext('Support'))
    ctx.acxAgentRuntime.registerBackend({ resolveTurnContext, searchKnowledge: async () => [] })
    const agent = await scopedAgent(ctx, 'persona-diagnostics')
    bindTurn(ctx, agent, 1)

    const diagnostics = await ctx.systemPrompt.assemble(assembleContextFor(agent))
    const unbound = await scopedAgent(ctx, 'persona-unbound')
    await ctx.systemPrompt.assemble(assembleContextFor(unbound, new AbortController().signal))

    expect(resolveTurnContext).not.toHaveBeenCalled()
    expect(renderPrompt(diagnostics)).toBe(ACX_CUSTOMER_SUPPORT_PERSONA)
  })

  it('refreshes the next bound turn and keeps different Agents isolated', async () => {
    const ctx = await harness()
    const resolveTurnContext = vi.fn()
      .mockResolvedValueOnce({ ...turnContext('One'), persona: { name: 'One' } })
      .mockResolvedValueOnce({ ...turnContext('Two'), persona: { name: 'Two' } })
      .mockResolvedValueOnce({ ...turnContext('Three'), persona: { name: 'Three' } })
    ctx.acxAgentRuntime.registerBackend({ resolveTurnContext, searchKnowledge: async () => [] })
    const first = await scopedAgent(ctx, 'persona-scope-one')
    const second = await scopedAgent(ctx, 'persona-scope-two')
    const release = bindTurn(ctx, first, 1)
    bindTurn(ctx, second, 1)
    const signal = new AbortController().signal

    expect(renderPrompt(await ctx.systemPrompt.assemble(assembleContextFor(first, signal)))).toContain('One')
    expect(renderPrompt(await ctx.systemPrompt.assemble(assembleContextFor(second, signal)))).toContain('Two')
    expect(renderPrompt(await ctx.systemPrompt.assemble(assembleContextFor(first, signal)))).toContain('One')
    release()
    bindTurn(ctx, first, 2)
    expect(renderPrompt(await ctx.systemPrompt.assemble(assembleContextFor(first, signal)))).toContain('Three')
    expect(resolveTurnContext).toHaveBeenCalledTimes(3)
  })

  it.each(['release', 'dispose', 'idle'] as const)(
    'shares an in-flight resolution and does not restore state after %s', async (cleanup) => {
    const ctx = await harness()
    let resolve!: (value: Runtime.AcxTurnContext) => void
    const pending = new Promise<Runtime.AcxTurnContext>(fulfill => { resolve = fulfill })
    const resolveTurnContext = vi.fn<Runtime.AcxAgentBackend['resolveTurnContext']>(() => pending)
    ctx.acxAgentRuntime.registerBackend({ resolveTurnContext, searchKnowledge: async () => [] })
    const agent = await scopedAgent(ctx, 'persona-release')
    const release = bindTurn(ctx, agent, 1)
    const signal = new AbortController().signal
    const first = ctx.systemPrompt.assemble(assembleContextFor(agent, signal))
    const second = ctx.systemPrompt.assemble(assembleContextFor(agent, signal))
    const outcomes = Promise.allSettled([first, second])
    await Promise.resolve()
    if (cleanup === 'release') release()
    else if (cleanup === 'dispose') agentEvents(ctx, agent).emit('agent/disposed', {})
    else agentEvents(ctx, agent).emit('agent/status', { status: 'idle' })
    resolve(turnContext('Late'))

    expect((await outcomes).every(outcome => outcome.status === 'rejected')).toBe(true)
    expect(resolveTurnContext).toHaveBeenCalledOnce()
    expect(resolveTurnContext.mock.calls[0]?.[2].aborted).toBe(true)
    expect(ctx.acxAgentRuntime.currentTurnFor(agent)).toBeUndefined()
    },
  )

  it('aborts backend resolution with the model turn and never commits a late result', async () => {
    const ctx = await harness()
    let resolve!: (value: Runtime.AcxTurnContext) => void
    const pending = new Promise<Runtime.AcxTurnContext>(fulfill => { resolve = fulfill })
    const resolveTurnContext = vi.fn<Runtime.AcxAgentBackend['resolveTurnContext']>(() => pending)
    ctx.acxAgentRuntime.registerBackend({ resolveTurnContext, searchKnowledge: async () => [] })
    const agent = await scopedAgent(ctx, 'persona-abort')
    bindTurn(ctx, agent, 1)
    const abort = new AbortController()
    const assembly = ctx.systemPrompt.assemble(assembleContextFor(agent, abort.signal))
    const outcome = Promise.allSettled([assembly])
    await Promise.resolve()
    abort.abort()
    resolve(turnContext('Late'))

    expect((await outcome)[0]?.status).toBe('rejected')
    expect(resolveTurnContext.mock.calls[0]?.[2].aborted).toBe(true)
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
