import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { renderPrompt, type AssembleContext, type PromptAssembly } from '@deepseek-ai/dsh-system-prompt'
import type { ToolDefinition, ToolGuard, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { describe, expect, it, vi } from 'vitest'
import {
  apply,
  FINALIZE_RESPONSE_TOOL_NAME,
  KNOWLEDGE_SEARCH_TOOL_NAME,
  TASK_ACTIVATE_TOOL_NAME,
  TASK_EXIT_TOOL_NAME,
  TASK_LIST_TOOL_NAME,
  type Config,
  type KnowledgeSearchValue,
} from '../src/agent.js'
import {
  AppId, KnowledgeBaseId, KnowledgeChunkId, KnowledgeDocumentId, TaskSopId, TenantId, UserId,
} from '../src/brand.js'
import type { AcxActiveTurn } from '../src/index.js'
import type { AcxTurnContext, KnowledgeChunk, TaskSop } from '../src/types.js'

const shipping: TaskSop = Object.freeze({
  id: TaskSopId('shipping'),
  name: 'Shipping',
  whenToUse: 'The customer asks about delivery.',
  instructions: 'Ask for {{order_number}} and preserve literal {{}}.',
  enabled: true,
  actions: [],
  knowledgeBaseIds: [KnowledgeBaseId('10'), KnowledgeBaseId('11'), KnowledgeBaseId('outside')],
})
const refunds: TaskSop = Object.freeze({
  ...shipping,
  id: TaskSopId('refunds'),
  name: 'Refunds',
  whenToUse: 'The customer asks about refunds.',
  instructions: 'Explain the refund policy.',
  knowledgeBaseIds: [KnowledgeBaseId('12')],
})
const noKnowledge: TaskSop = Object.freeze({
  ...shipping, id: TaskSopId('no-knowledge'), name: 'Clarification', knowledgeBaseIds: [],
})
const binding = Object.freeze({
  tenantId: TenantId('tenant-1'), appId: AppId('42'), userId: UserId('user-1'), channel: 'web',
})

function activeTurn(tasks: readonly TaskSop[] = [shipping, refunds, noKnowledge], turn = 3): AcxActiveTurn {
  const context: AcxTurnContext = {
    app: { id: binding.appId, tenantId: binding.tenantId, name: 'Support', conversationMode: 'agent' },
    knowledgeBases: [
      { id: KnowledgeBaseId('10'), name: 'Shipping docs', enabled: true },
      { id: KnowledgeBaseId('11'), name: 'Disabled docs', enabled: false },
      { id: KnowledgeBaseId('12'), name: 'Refund docs', enabled: true },
    ],
    taskSops: tasks,
    resolvedAt: turn,
  }
  return {
    turn, binding, context,
    userMetadata: { locale: 'zh-CN' }, access: { authorization: 'Bearer first-turn-secret' },
  }
}

function chunk(id = '100', knowledgeBaseId = '10'): KnowledgeChunk {
  return {
    id: KnowledgeChunkId(id), documentId: KnowledgeDocumentId(`doc-${id}`),
    knowledgeBaseId: KnowledgeBaseId(knowledgeBaseId), documentName: 'Support guide',
    documentUrl: '', documentFileId: '', text: `Evidence text ${id}`, score: 0.9,
  }
}

type AroundHook = (event: { agent: Agent; turn?: number; step?: number; status?: 'idle' }, next: () => Promise<unknown>) => unknown
type AssemblyHook = (assembly: PromptAssembly, context: AssembleContext, next: () => Promise<PromptAssembly>) => Promise<PromptAssembly>
type Call = Readonly<{ name: string; args: unknown; callId: ReturnType<typeof ToolCallId>; seq: number; turn: number; step: number }>
interface CompletedCall { readonly call: Call; readonly value: unknown }
interface ResultOptions {
  readonly isError?: boolean
  readonly meta?: unknown
  readonly step?: number
  readonly callId?: string
  readonly sourceEventSeqs?: number[]
  readonly omitSurfaceOp?: boolean
}

/** Exercises the public hooks with durable call/result identities; no model or service is started. */
function harness(initial = activeTurn(), config: Config = { knowledgeSearchEnabled: true, taskSopEnabled: true }) {
  let active: AcxActiveTurn | undefined = initial
  let step = 0
  let sequence = 0
  let callCount = 0
  let assemblyHook: AssemblyHook | undefined
  let sessionListener: ((session: Agent['session'], event: SessionEvent) => void) | undefined
  const hooks = new Map<string, AroundHook>()
  const definitions = new Map<string, ToolDefinition>()
  const guards: ToolGuard[] = []
  const agent = { session: {}, status: 'running', steer: vi.fn() } as unknown as Agent
  const concludeTurn = vi.fn()
  const controller = new AbortController()
  const backendSearch = vi.fn<Context['acxAgentRuntime']['searchKnowledge']>(async () => [chunk()])
  // AcxAgentRuntime returns an empty result before reaching its backend for an empty scope.
  const searchKnowledge = vi.fn<Context['acxAgentRuntime']['searchKnowledge']>(async (request, scope, signal) =>
    scope.allowedKnowledgeBaseIds.length === 0 ? [] : backendSearch(request, scope, signal))
  const currentTurnFor = vi.fn((candidate: Agent) => candidate === agent ? active : undefined)
  const context = {
    acxAgentRuntime: { hasBackend: true, currentTurnFor, searchKnowledge },
    systemPrompt: { section: vi.fn(), getSectionOrder: vi.fn(() => 2_000) },
    tools: {
      register: vi.fn((definition: ToolDefinition) => {
        definitions.set(definition.name, definition)
        return vi.fn(() => definitions.delete(definition.name))
      }),
      guard: vi.fn((guard: ToolGuard) => {
        guards.push(guard)
        return vi.fn(() => { guards.splice(guards.indexOf(guard), 1) })
      }),
    },
    get: vi.fn((service: string) => service === 'acxAgentBackend' ? {} : undefined),
    inject: vi.fn((_services: string[], callback: (injected: Context) => void) => {
      callback(context as unknown as Context)
      return {} as never
    }),
    on: vi.fn((event: string, listener: unknown) => {
      if (event === 'system-prompt/assemble') assemblyHook = listener as AssemblyHook
      else if (event === 'session/event') sessionListener = listener as typeof sessionListener
      else hooks.set(event, listener as AroundHook)
      return vi.fn()
    }),
  }
  apply(context as unknown as Context, { maxModelCalls: 32, maxSearches: 32, ...config })

  function tool(name: string): ToolDefinition {
    const definition = definitions.get(name)
    if (definition === undefined) throw new Error(`Tool ${name} was not registered`)
    return definition
  }
  function publish(event: SessionEvent): void {
    if (sessionListener === undefined) throw new Error('Session hook was not registered')
    sessionListener(agent.session, event)
  }
  function announce(name: string, args: unknown = {}, callId = `call-${++callCount}`): Call {
    const call = { name, args, callId: ToolCallId(callId), seq: ++sequence, turn: active?.turn ?? initial.turn, step }
    publish({
      type: 'tool/call', seq: call.seq, time: Date.now(),
      data: { turn: call.turn, step: call.step, callId: call.callId, name, arguments: JSON.stringify(args) },
    } as SessionEvent)
    return call
  }
  function execution(call: Call, signal = controller.signal): ToolRunContext {
    return {
      agent, signal, callId: call.callId, rootCallId: call.callId, name: call.name,
      arguments: call.args, concludeTurn, deferContext: vi.fn(), token: {} as ToolRunContext['token'],
    }
  }
  async function execute(call: Call, signal = controller.signal): Promise<CompletedCall> {
    return { call, value: await tool(call.name).execute(call.args, execution(call, signal)) }
  }
  async function invoke(name: string, args: unknown = {}, signal = controller.signal): Promise<CompletedCall> {
    return execute(announce(name, args), signal)
  }
  function result(completed: CompletedCall, options: ResultOptions = {}): void {
    const { call, value } = completed
    const definition = tool(call.name)
    const json = value as Parameters<ToolDefinition['output']['render']>[1]
    const meta = 'meta' in options ? options.meta : definition.output.presentationMeta?.(call.args, json)
    publish({
      type: 'tool/result', seq: ++sequence, time: Date.now(),
      ...(options.omitSurfaceOp ? {} : { surfaceOp: 'append' }),
      sourceEventSeqs: options.sourceEventSeqs ?? [call.seq],
      data: {
        turn: call.turn, step: options.step ?? call.step,
        message: createToolResultMessage({
          callId: ToolCallId(options.callId ?? call.callId), isError: options.isError ?? false,
          content: definition.output.render(call.args, json),
        }),
        ...(meta === undefined ? {} : { meta }),
      },
    } as SessionEvent)
  }
  async function assemble(
    next: () => Promise<PromptAssembly> = async () => ({ sections: [], contexts: [], tools: [], variables: {} }),
    assemblyContext: AssembleContext = { agent, signal: controller.signal },
  ) {
    if (assemblyHook === undefined) throw new Error('Assembly hook was not registered')
    return assemblyHook({ sections: [], contexts: [], tools: [], variables: {} }, assemblyContext, next)
  }
  async function beginRequest(): Promise<void> {
    const request = hooks.get('agent/request')
    if (request === undefined) throw new Error('Request hook was not registered')
    await request({ agent, turn: active?.turn ?? initial.turn, step }, async () => undefined)
  }
  async function nextStep(): Promise<PromptAssembly> {
    step += 1
    const assembly = await assemble()
    await beginRequest()
    return assembly
  }
  async function select(taskId: string): Promise<PromptAssembly> {
    result(await invoke(TASK_ACTIVATE_TOOL_NAME, { taskId }))
    return nextStep()
  }
  function lifecycle(event: 'agent/status' | 'agent/disposed'): void {
    const hook = hooks.get(event)
    if (hook === undefined) throw new Error(`${event} was not registered`)
    hook({ agent, status: 'idle' }, async () => undefined)
  }
  return {
    tool, definitions, agent, controller, searchKnowledge, backendSearch, currentTurnFor, concludeTurn,
    announce, execute, execution, invoke, result, assemble, beginRequest, nextStep, select,
    guard(execution: Parameters<ToolGuard>[0]): string | undefined {
      if (guards.length === 0) throw new Error('Tool guard was not registered')
      for (const guard of guards) {
        const reason = guard(execution)
        if (reason !== undefined) return reason
      }
      return undefined
    },
    setActive(value: AcxActiveTurn | undefined) { active = value },
    nextTurn(value: AcxActiveTurn, disposed = false) {
      lifecycle(disposed ? 'agent/disposed' : 'agent/status')
      active = value
      step = 0
    },
  }
}

describe('ACX read-only Task SOP Agent contribution', () => {
  it('defaults to disabled and requires knowledge search when enabled', () => {
    const test = harness(activeTurn(), { knowledgeSearchEnabled: true })
    expect(test.definitions.has(TASK_LIST_TOOL_NAME)).toBe(false)
    expect(test.definitions.has(TASK_ACTIVATE_TOOL_NAME)).toBe(false)
    expect(test.definitions.has(TASK_EXIT_TOOL_NAME)).toBe(false)
    expect(() => harness(activeTurn(), { taskSopEnabled: true })).toThrow(/knowledgeSearchEnabled/)
  })

  it('lists only enabled tasks with no actions or unresolved selection policies', async () => {
    const test = harness(activeTurn([
      shipping,
      { ...shipping, id: TaskSopId('disabled'), enabled: false },
      { ...shipping, id: TaskSopId('action'), actions: [{ name: 'refund', description: 'Issue money', inputSchema: {} }] },
      { ...shipping, id: TaskSopId('conditional'), selectionPolicy: {} },
    ]))
    await test.nextStep()
    const listed = await test.invoke(TASK_LIST_TOOL_NAME)
    expect(listed.value).toEqual({
      tasks: [{ id: 'shipping', name: shipping.name, whenToUse: shipping.whenToUse }], activeTaskId: null,
    })
    expect(JSON.stringify(listed.value)).not.toMatch(/instructions|knowledgeBase|authorization|first-turn-secret/)
    for (const taskId of ['disabled', 'action', 'conditional', 'missing']) {
      await expect(test.invoke(TASK_ACTIVATE_TOOL_NAME, { taskId })).rejects.toThrow(/unavailable/)
    }
    for (const name of [TASK_LIST_TOOL_NAME, TASK_ACTIVATE_TOOL_NAME, TASK_EXIT_TOOL_NAME]) {
      expect(JSON.stringify(test.tool(name).parameters)).not.toMatch(/appId|tenantId|knowledgeBase|authorization/)
    }
  })

  it('waits for inner runtime resolution and renders instructions as literal variable data', async () => {
    const test = harness()
    test.setActive(undefined)
    const first = await test.assemble(async () => {
      test.setActive(activeTurn())
      return { sections: [{ name: 'existing', text: 'Existing guidance.' }], contexts: [], tools: [], variables: {} }
    })
    expect(renderPrompt(first)).toContain('Existing guidance.')
    expect(renderPrompt(first)).not.toContain(shipping.instructions)
    await test.nextStep()
    const assembly = await test.select('shipping')
    expect(assembly.sections.filter(section => section.name === 'acx:task-sop')).toHaveLength(1)
    expect(assembly.sections.find(section => section.name === 'acx:task-sop')?.text).toBe('{{acx_task_sop}}')
    expect(renderPrompt(assembly)).toContain(shipping.instructions)
    expect(renderPrompt(assembly)).toContain('{{order_number}}')
    expect(renderPrompt(assembly)).toContain('{{}}')
  })

  it('blocks search, finalization, and another transition until a committed change reaches next assembly', async () => {
    const test = harness()
    await test.nextStep()
    const activate = await test.invoke(TASK_ACTIVATE_TOOL_NAME, { taskId: 'shipping' })
    expect(activate.value).toMatchObject({ taskId: 'shipping', token: expect.any(Number) })
    expect(test.tool(TASK_ACTIVATE_TOOL_NAME).output.presentationMeta?.(activate.call.args, activate.value as never))
      .toEqual({ acxTaskSopChange: activate.value })
    const blocked = async () => {
      await expect(test.invoke(KNOWLEDGE_SEARCH_TOOL_NAME, { query: 'shipping' })).rejects.toThrow(/next model step/)
      await expect(test.invoke(FINALIZE_RESPONSE_TOOL_NAME, { kind: 'social', answer: 'Hello', sourceIds: [] }))
        .rejects.toThrow(/next model step/)
      await expect(test.invoke(TASK_EXIT_TOOL_NAME)).rejects.toThrow(/next model step/)
    }
    await blocked()
    test.result(activate)
    await blocked()
    await expect(test.beginRequest()).rejects.toThrow(/next model step/)
    const assembly = await test.nextStep()
    expect(renderPrompt(assembly)).toContain(shipping.instructions)
    expect((await test.invoke(TASK_LIST_TOOL_NAME)).value).toMatchObject({ activeTaskId: 'shipping' })
    await test.invoke(KNOWLEDGE_SEARCH_TOOL_NAME, { query: 'shipping' })
    expect(test.searchKnowledge).toHaveBeenCalledOnce()
  })

  it('limits active SOP schemas to the five read-only task tools and restores host schemas after exit', async () => {
    const test = harness()
    const schemas = [
      ...test.definitions.values(),
      { name: 'issue_refund', description: 'Transfer money.', parameters: {} },
      { name: 'knowledge_search_untrusted', description: 'Search arbitrary services.', parameters: {} },
    ]
    const assembled = async (): Promise<PromptAssembly> => ({
      sections: [], contexts: [], variables: {}, tools: schemas,
    })
    await test.nextStep()
    expect((await test.assemble(assembled)).tools).toEqual(schemas)
    await test.select('shipping')
    expect((await test.assemble(assembled)).tools.map(tool => tool.name).sort()).toEqual([
      KNOWLEDGE_SEARCH_TOOL_NAME, FINALIZE_RESPONSE_TOOL_NAME,
      TASK_LIST_TOOL_NAME, TASK_ACTIVATE_TOOL_NAME, TASK_EXIT_TOOL_NAME,
    ].sort())
    // Filtering must leave the original provider's schema list intact.
    expect(schemas.some(tool => tool.name === 'issue_refund')).toBe(true)
    test.result(await test.invoke(TASK_EXIT_TOOL_NAME))
    await test.nextStep()
    expect((await test.assemble(assembled)).tools).toEqual(schemas)
  })

  it('denies direct host action dispatch while an SOP is active, independently of schema visibility', async () => {
    const test = harness()
    await test.nextStep()
    const hostAction = test.execution(test.announce('issue_refund'))
    expect(test.guard(hostAction)).toBeUndefined()
    await test.select('shipping')
    expect(test.guard(hostAction)).toEqual(expect.any(String))
    for (const name of [
      KNOWLEDGE_SEARCH_TOOL_NAME, FINALIZE_RESPONSE_TOOL_NAME,
      TASK_LIST_TOOL_NAME, TASK_ACTIVATE_TOOL_NAME, TASK_EXIT_TOOL_NAME,
    ]) {
      expect(test.guard(test.execution(test.announce(name)))).toBeUndefined()
    }
  })

  it('denies every subsequent dispatch during both pending and committed task transitions', async () => {
    const test = harness()
    await test.nextStep()
    const blockedNames = [
      'issue_refund', KNOWLEDGE_SEARCH_TOOL_NAME, FINALIZE_RESPONSE_TOOL_NAME,
      TASK_LIST_TOOL_NAME, TASK_ACTIVATE_TOOL_NAME, TASK_EXIT_TOOL_NAME,
    ]
    const assertAllDenied = () => {
      for (const name of blockedNames) {
        expect(test.guard(test.execution(test.announce(name)))).toEqual(expect.any(String))
      }
    }
    const activation = await test.invoke(TASK_ACTIVATE_TOOL_NAME, { taskId: 'shipping' })
    assertAllDenied()
    test.result(activation)
    assertAllDenied()
    await test.nextStep()
    expect(test.guard(test.execution(test.announce(TASK_LIST_TOOL_NAME)))).toBeUndefined()

    const exit = await test.invoke(TASK_EXIT_TOOL_NAME)
    assertAllDenied()
    test.result(exit)
    assertAllDenied()
    await test.nextStep()
    expect(test.guard(test.execution(test.announce('issue_refund')))).toBeUndefined()
  })

  it('does not apply an Agent SOP to diagnostic assembly or unowned tool calls', async () => {
    const test = harness()
    await test.nextStep()
    await test.select('shipping')
    const diagnostic: PromptAssembly = {
      sections: [{ name: 'diagnostic', text: 'Diagnostics only.' }], contexts: [], variables: {},
      tools: [{ name: 'issue_refund', description: 'Transfer money.', parameters: {} }],
    }
    expect(await test.assemble(async () => diagnostic, {})).toEqual(diagnostic)
    const { agent: _agent, ...unowned } = test.execution(test.announce('issue_refund'))
    expect(test.guard(unowned)).toBeUndefined()
    expect(test.guard({ ...unowned, agent: { session: {}, status: 'running' } as Agent })).toBeUndefined()
  })

  it.each(['error', 'aborted', 'missing metadata', 'wrong token', 'wrong task'] as const)(
    'rejects activation when the committed result has %s', async (failure) => {
      const test = harness()
      await test.nextStep()
      const abort = new AbortController()
      const completed = await test.invoke(TASK_ACTIVATE_TOOL_NAME, { taskId: 'shipping' }, abort.signal)
      const change = completed.value as { token: number; taskId: string }
      if (failure === 'aborted') abort.abort()
      test.result(completed, {
        isError: failure === 'error',
        ...(failure === 'missing metadata' ? { meta: {} } : {}),
        ...(failure === 'wrong token' ? { meta: { acxTaskSopChange: { ...change, token: change.token + 1 } } } : {}),
        ...(failure === 'wrong task' ? { meta: { acxTaskSopChange: { ...change, taskId: 'refunds' } } } : {}),
      })
      expect(renderPrompt(await test.nextStep())).not.toContain(shipping.instructions)
      expect((await test.invoke(TASK_LIST_TOOL_NAME)).value).toMatchObject({ activeTaskId: null })
    },
  )

  it.each(['not append', 'wrong source', 'multiple sources', 'wrong step', 'wrong call'] as const)(
    'ignores a result with %s instead of accepting its task selection', async (failure) => {
      const test = harness()
      await test.nextStep()
      const completed = await test.invoke(TASK_ACTIVATE_TOOL_NAME, { taskId: 'shipping' })
      const options: ResultOptions = failure === 'not append' ? { omitSurfaceOp: true }
        : failure === 'wrong source' ? { sourceEventSeqs: [completed.call.seq + 1] }
          : failure === 'multiple sources' ? { sourceEventSeqs: [completed.call.seq, completed.call.seq + 1] }
            : failure === 'wrong step' ? { step: completed.call.step + 1 }
              : { callId: 'unrelated-call' }
      test.result(completed, options)
      await expect(test.invoke(KNOWLEDGE_SEARCH_TOOL_NAME, { query: 'shipping' })).rejects.toThrow(/next model step/)
      test.result(completed)
      expect(renderPrompt(await test.nextStep())).toContain(shipping.instructions)
    },
  )

  it('requires a live owning Agent and matching recorded call identity', async () => {
    const test = harness()
    await test.nextStep()
    const call = test.announce(TASK_ACTIVATE_TOOL_NAME, { taskId: 'shipping' })
    const execution = test.execution(call)
    const { agent: _agent, ...withoutAgent } = execution
    const { callId: _callId, ...withoutCallId } = execution
    await expect(test.tool(call.name).execute(call.args, withoutAgent as ToolRunContext)).rejects.toThrow()
    await expect(test.tool(call.name).execute(call.args, withoutCallId as ToolRunContext)).rejects.toThrow()
    await expect(test.tool(call.name).execute(call.args, { ...execution, callId: ToolCallId('not-recorded') })).rejects.toThrow()
    const other = test.announce(TASK_EXIT_TOOL_NAME)
    await expect(test.tool(call.name).execute(call.args, test.execution(other))).rejects.toThrow()
    const duplicate = test.announce(TASK_ACTIVATE_TOOL_NAME, call.args, 'duplicate')
    test.announce(TASK_ACTIVATE_TOOL_NAME, call.args, 'duplicate')
    await expect(test.execute(duplicate)).rejects.toThrow()
  })

  it('narrows retrieval to the enabled App/task intersection and restores App scope only after exit', async () => {
    const test = harness()
    await test.nextStep()
    await test.select('shipping')
    await test.invoke(KNOWLEDGE_SEARCH_TOOL_NAME, { query: 'shipping' })
    expect(test.searchKnowledge.mock.calls[0]?.[1]).toMatchObject({ allowedKnowledgeBaseIds: ['10'] })
    const exit = await test.invoke(TASK_EXIT_TOOL_NAME)
    expect(exit.value).toMatchObject({ taskId: null, token: expect.any(Number) })
    test.result(exit)
    await expect(test.invoke(KNOWLEDGE_SEARCH_TOOL_NAME, { query: 'refund' })).rejects.toThrow(/next model step/)
    await test.nextStep()
    await test.invoke(KNOWLEDGE_SEARCH_TOOL_NAME, { query: 'refund' })
    expect(test.searchKnowledge.mock.calls[1]?.[1]).toMatchObject({ allowedKnowledgeBaseIds: ['10', '12'] })
  })

  it('does not call retrieval with an empty task scope and permits only a later limitation', async () => {
    const test = harness()
    await test.nextStep()
    await test.select('no-knowledge')
    const searched = await test.invoke(KNOWLEDGE_SEARCH_TOOL_NAME, { query: 'anything' })
    expect(searched.value).toMatchObject({ evidence: [] })
    expect(test.backendSearch).not.toHaveBeenCalled()
    expect(test.searchKnowledge.mock.calls[0]?.[1]).toMatchObject({ allowedKnowledgeBaseIds: [] })
    test.result(searched)
    await test.nextStep()
    expect((await test.invoke(FINALIZE_RESPONSE_TOOL_NAME, {
      kind: 'limitation', answer: 'No knowledge is available for this task.', sourceIds: [],
    })).value).toMatchObject({ evidenceStatus: 'empty' })
  })

  it('clears task evidence, ignores late old-step results, and never reuses source IDs for different chunks', async () => {
    const test = harness()
    await test.nextStep()
    const old = await test.invoke(KNOWLEDGE_SEARCH_TOOL_NAME, { query: 'shipping' })
    test.result(old)
    const late = await test.invoke(KNOWLEDGE_SEARCH_TOOL_NAME, { query: 'old pending search' })
    expect((old.value as KnowledgeSearchValue).evidence[0]?.sourceId).toBe('K1')
    await test.select('refunds')
    test.result(late)
    await test.nextStep()
    await expect(test.invoke(FINALIZE_RESPONSE_TOOL_NAME, {
      kind: 'answer', answer: 'Old answer.[[cite:K1]]', sourceIds: ['K1'],
    })).rejects.toThrow(/visible before this model request/)
    test.searchKnowledge.mockResolvedValueOnce([chunk('101', '12')])
    const fresh = await test.invoke(KNOWLEDGE_SEARCH_TOOL_NAME, { query: 'refund' })
    expect((fresh.value as KnowledgeSearchValue).evidence[0]?.sourceId).toBe('K2')
    test.result(fresh)
    await test.nextStep()
    expect((await test.invoke(FINALIZE_RESPONSE_TOOL_NAME, {
      kind: 'answer', answer: 'Refund policy.[[cite:K2]]', sourceIds: ['K2'],
    })).value).toMatchObject({ citations: [{ citationId: 'K2' }] })
  })

  it('clears a prior empty result when the task changes', async () => {
    const test = harness()
    await test.nextStep()
    test.searchKnowledge.mockResolvedValueOnce([])
    test.result(await test.invoke(KNOWLEDGE_SEARCH_TOOL_NAME, { query: 'missing' }))
    await test.select('shipping')
    await expect(test.invoke(FINALIZE_RESPONSE_TOOL_NAME, {
      kind: 'limitation', answer: 'Nothing found.', sourceIds: [],
    })).rejects.toThrow(/empty or failed/)
  })

  it('keeps only the selection across idle and uses freshly supplied turn authorization', async () => {
    const test = harness()
    await test.nextStep()
    await test.select('shipping')
    test.nextTurn({ ...activeTurn(undefined, 4), access: { authorization: 'Bearer renewed-secret' } })
    const assembly = await test.nextStep()
    expect(renderPrompt(assembly)).toContain(shipping.instructions)
    await test.invoke(KNOWLEDGE_SEARCH_TOOL_NAME, { query: 'shipping' })
    expect(test.searchKnowledge.mock.calls[0]?.[1]).toMatchObject({
      allowedKnowledgeBaseIds: ['10'], access: { authorization: 'Bearer renewed-secret' },
    })
    expect(JSON.stringify(assembly)).not.toMatch(/first-turn-secret|renewed-secret/)
  })

  it.each(['disabled', 'deleted', 'changed', 'new binding', 'disposed'] as const)(
    'drops the continuation hint when the next turn has %s', async (reason) => {
      const test = harness()
      await test.nextStep()
      await test.select('shipping')
      const tasks = reason === 'disabled' ? [{ ...shipping, enabled: false }]
        : reason === 'deleted' ? []
          : reason === 'changed' ? [{ ...shipping, instructions: 'A changed SOP.' }]
            : [shipping]
      const next = activeTurn(tasks, 4)
      test.nextTurn(reason === 'new binding' ? { ...next, binding: { ...binding, userId: UserId('another-user') } } : next, reason === 'disposed')
      expect(renderPrompt(await test.nextStep())).not.toContain(shipping.instructions)
      expect((await test.invoke(TASK_LIST_TOOL_NAME)).value).toMatchObject({ activeTaskId: null })
    },
  )
})
