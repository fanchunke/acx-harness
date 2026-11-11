import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { KnowledgeError, type KnowledgeErrorCode } from '../src/types.js'
import {
  apply,
  Config,
  FINALIZE_RESPONSE_TOOL_NAME,
  formatKnowledgeSearchOutput,
  inject,
  KNOWLEDGE_SEARCH_TOOL_NAME,
  type KnowledgeSearchValue,
  name,
  renderPersona,
} from '../src/agent.js'

function harness(activeTurn: unknown) {
  const tools = new Map<string, ToolDefinition>()
  const listeners = new Map<string, (event: unknown, next: () => unknown) => unknown>()
  let sessionListener: ((session: Agent['session'], event: SessionEvent) => void) | undefined
  const searchKnowledge = vi.fn(async () => [
    {
      id: '100',
      documentId: '200',
      knowledgeBaseId: '10',
      documentName: 'Shipping guide',
      documentUrl: 'https://docs.example.test/shipping',
      documentFileId: 'file-1',
      text: '😀abcd',
      score: 0.91,
    },
  ])
  const section = vi.fn()
  const agent = { session: {}, status: 'running', steer: vi.fn() } as unknown as Agent
  const concludeTurn = vi.fn()
  const signal = new AbortController().signal
  const context = {
    acxAgentRuntime: {
      hasBackend: true,
      currentTurnFor: vi.fn(() => activeTurn),
      searchKnowledge,
    },
    systemPrompt: { section, getSectionOrder: vi.fn(() => 2_000) },
    tools: {
      register: vi.fn((definition: ToolDefinition) => {
        tools.set(definition.name, definition)
        return vi.fn()
      }),
    },
    get: vi.fn((service: string) => service === 'acxAgentBackend'
      && context.acxAgentRuntime.hasBackend ? {} : undefined),
    inject: vi.fn((_services: string[], callback: (injected: Context) => void) => {
      if (context.acxAgentRuntime.hasBackend) callback(context as unknown as Context)
      return {} as never
    }),
    on: vi.fn((event: string, listener: unknown) => {
      if (event === 'session/event') {
        sessionListener = listener as (session: Agent['session'], event: SessionEvent) => void
      } else {
        listeners.set(event, listener as (event: unknown, next: () => unknown) => unknown)
      }
      return vi.fn()
    }),
  }
  return {
    context: context as unknown as Context,
    searchKnowledge,
    section,
    agent,
    concludeTurn,
    execution: { agent, signal, concludeTurn } as never,
    async beginRequest() {
      const request = listeners.get('agent/request')
      if (request === undefined) throw new Error('request hook was not registered')
      await request({ agent }, async () => undefined)
    },
    publishSearch(value: KnowledgeSearchValue, isError = false, errorCode?: string) {
      if (sessionListener === undefined) throw new Error('session listener was not registered')
      sessionListener(agent.session, {
        type: 'tool/call', data: { turn: 3, step: 1, callId: 'search-1', name: KNOWLEDGE_SEARCH_TOOL_NAME },
      } as SessionEvent)
      sessionListener(agent.session, {
        type: 'tool/result',
        data: {
          turn: 3,
          step: 1,
          ...(errorCode === undefined ? {} : { error: { name: 'KnowledgeError', code: errorCode, message: 'Knowledge search failed' } }),
          message: {
            role: 'tool',
            content: [{
              type: 'tool-result', toolCallId: 'search-1', isError,
              content: [{ type: 'text', text: formatKnowledgeSearchOutput(value) }],
            }],
          },
          meta: {
            sourceRefs: value.evidence.map(({ text: _text, ...source }) => source),
            outputTruncated: value.outputTruncated,
          },
        },
      } as SessionEvent)
    },
    publishFinal(value: unknown, isError = false) {
      if (sessionListener === undefined) throw new Error('session listener was not registered')
      sessionListener(agent.session, {
        type: 'tool/call', data: { turn: 3, step: 2, callId: 'final-1', name: FINALIZE_RESPONSE_TOOL_NAME },
      } as SessionEvent)
      sessionListener(agent.session, {
        type: 'tool/result',
        data: {
          turn: 3,
          step: 2,
          message: {
            role: 'tool',
            content: [{ type: 'tool-result', toolCallId: 'final-1', isError, content: [] }],
          },
          meta: { acxFinalResponse: value },
        },
      } as SessionEvent)
    },
    hook: (event: string) => {
      const listener = listeners.get(event)
      if (listener === undefined) throw new Error(`${event} hook was not registered`)
      return listener
    },
    preStep: () => {
      const preStep = listeners.get('agent/pre-step')
      if (preStep === undefined) throw new Error('pre-step guard was not registered')
      return preStep
    },
    tool: (toolName = KNOWLEDGE_SEARCH_TOOL_NAME) => {
      const tool = tools.get(toolName)
      if (tool === undefined) throw new Error('tool was not registered')
      return tool
    },
  }
}

const ACTIVE_TURN = Object.freeze({
  turn: 3,
  binding: Object.freeze({
    tenantId: 'tenant-1',
    appId: '42',
    userId: 'user-1',
    channel: 'web',
  }),
  context: Object.freeze({
    app: Object.freeze({
      id: '42',
      tenantId: 'tenant-1',
      name: 'Support',
      timezone: 'Asia/Shanghai',
      conversationMode: 'agent',
    }),
    persona: Object.freeze({ name: 'Xiaozhi' }),
    knowledgeBases: Object.freeze([
      Object.freeze({ id: '10', name: 'Enabled', enabled: true }),
      Object.freeze({ id: '11', name: 'Disabled', enabled: false }),
    ]),
    taskSops: Object.freeze([]),
    resolvedAt: 1,
  }),
  userMetadata: Object.freeze({ locale: 'zh-CN' }),
  access: Object.freeze({ authorization: 'Bearer delegated-secret' }),
})

describe('ACX Agent contribution', () => {
  it('registers Persona guidance and exposes only query to the model', () => {
    const test = harness(ACTIVE_TURN)
    apply(test.context, { knowledgeSearchEnabled: true })

    expect(name).toBe('acx-agent')
    expect(inject).toEqual(['acxAgentRuntime', 'systemPrompt', 'tools'])
    expect(test.section).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(test.tool().parameters)).toContain('query')
    expect(JSON.stringify(test.tool().parameters)).not.toMatch(/tenant|appId|knowledgeBase|authorization/i)
    expect(renderPersona({
      name: 'Xiaozhi',
      tone: 'Friendly',
      responsibilities: 'Answer product questions.',
    })).toContain('Communication style: Friendly')
  })

  it('derives trusted scope, bounds output, and persists no revision or secrets', async () => {
    const test = harness(ACTIVE_TURN)
    apply(test.context, { knowledgeSearchEnabled: true, maxEvidenceScalars: 3 })
    const signal = new AbortController().signal
    const value = await test.tool().execute(
      { query: 'How long does shipping take?' },
      { agent: { status: 'running' } as Agent, signal } as never,
    ) as { evidence: Array<{ text: string }>; outputTruncated: boolean }

    expect(test.searchKnowledge).toHaveBeenCalledWith(
      { query: 'How long does shipping take?', maxResults: 5, minScore: 0.01 },
      {
        appId: '42',
        allowedKnowledgeBaseIds: ['10'],
        appTimezone: 'Asia/Shanghai',
        userMetadata: { locale: 'zh-CN' },
        access: { authorization: 'Bearer delegated-secret' },
      },
      signal,
    )
    expect(value.evidence[0]?.text).toBe('😀ab')
    expect(value.outputTruncated).toBe(true)
    expect(value).not.toHaveProperty('revision')
    expect(JSON.stringify(value)).not.toContain('https://docs.example.test/shipping')
    expect(JSON.stringify(value)).not.toContain('file-1')

    const metadata = test.tool().output.presentationMeta?.(
      { query: 'How long does shipping take?' },
      value as never,
    )
    const serialized = JSON.stringify(metadata)
    expect(serialized).toContain('Shipping guide')
    expect(serialized).not.toContain('😀ab')
    expect(serialized).not.toContain('delegated-secret')
    expect(serialized).not.toContain('revision')
    expect(serialized).not.toContain('https://docs.example.test/shipping')
    expect(serialized).not.toContain('file-1')
  })

  it('keeps citation identities stable across repeated searches in the same turn', async () => {
    const test = harness(ACTIVE_TURN)
    apply(test.context, { knowledgeSearchEnabled: true })
    const first = await test.tool().execute({ query: 'shipping' }, test.execution) as KnowledgeSearchValue
    const second = await test.tool().execute({ query: 'delivery' }, test.execution) as KnowledgeSearchValue

    expect(first.evidence[0]?.sourceId).toBe('K1')
    expect(second.evidence[0]?.sourceId).toBe('K1')
    expect(formatKnowledgeSearchOutput(first)).toContain('Evidence K1')
    expect(formatKnowledgeSearchOutput(first)).not.toContain('https://docs.example.test')
  })

  it('rejects unknown citations and factual replies with no current-turn sources', async () => {
    const test = harness(ACTIVE_TURN)
    apply(test.context, { knowledgeSearchEnabled: true })
    const finalize = test.tool(FINALIZE_RESPONSE_TOOL_NAME)

    await expect(finalize.execute({
      kind: 'answer', answer: 'It takes three days.', sourceIds: [],
    }, test.execution)).rejects.toThrow(/current-turn sources/)
    const evidence = await test.tool().execute({ query: 'shipping' }, test.execution) as KnowledgeSearchValue
    test.publishSearch(evidence)
    await test.beginRequest()
    await expect(finalize.execute({
      kind: 'answer', answer: 'Three days.[[cite:K9]]', sourceIds: ['K1'],
    }, test.execution)).rejects.toThrow(/invalid or unselected citations/)
    await expect(finalize.execute({
      kind: 'answer', answer: 'Three days.', sourceIds: ['K1'],
    }, test.execution)).rejects.toThrow(/must cite/)
    expect(test.concludeTurn).not.toHaveBeenCalled()
  })

  it('finalizes factual answers with source anchors and concludes exactly once', async () => {
    const test = harness(ACTIVE_TURN)
    apply(test.context, { knowledgeSearchEnabled: true })
    const evidence = await test.tool().execute({ query: 'shipping' }, test.execution) as KnowledgeSearchValue
    test.publishSearch(evidence)
    await test.beginRequest()
    const finalize = test.tool(FINALIZE_RESPONSE_TOOL_NAME)
    const args = { kind: 'answer', answer: '😀已找到[[cite:K1]]', sourceIds: ['K1'] }
    const result = await finalize.execute(args, test.execution)

    expect(result).toMatchObject({
      kind: 'answer', answer: '😀已找到', evidenceStatus: 'nonempty', usage: null,
      citations: [{ citationId: 'K1', anchors: [{ responseIndex: 0, textOffset: 4 }] }],
    })
    expect(finalize.output.presentationMeta?.(args, result as never)).toEqual({ acxFinalResponse: result })
    expect(test.concludeTurn).toHaveBeenCalledOnce()
    test.publishFinal(result)
    await expect(finalize.execute(args, test.execution)).rejects.toThrow(/already finalized/)
    await expect(test.tool().execute({ query: 'later' }, test.execution)).rejects.toThrow(/already finalized/)
    test.hook('agent/turn-stopping')({ agent: test.agent }, vi.fn())
    expect(test.agent.steer).not.toHaveBeenCalled()
  })

  it('does not commit a final response until its successful tool result is recorded', async () => {
    const test = harness(ACTIVE_TURN)
    apply(test.context, { knowledgeSearchEnabled: true })
    const finalize = test.tool(FINALIZE_RESPONSE_TOOL_NAME)
    const args = { kind: 'social', answer: 'Hello!', sourceIds: [] }
    const result = await finalize.execute(args, test.execution)
    test.publishFinal(result, true)
    test.hook('agent/turn-stopping')({ agent: test.agent }, vi.fn())
    expect(test.agent.steer).toHaveBeenCalledOnce()

    const retried = await finalize.execute(args, test.execution)
    test.publishFinal(retried)
    test.hook('agent/turn-stopping')({ agent: test.agent }, vi.fn())
    expect(test.agent.steer).toHaveBeenCalledOnce()
    expect(test.concludeTurn).toHaveBeenCalledTimes(2)
  })

  it.each(['social', 'clarify'])('allows %s without retrieval', async (kind) => {
    const test = harness(ACTIVE_TURN)
    apply(test.context, { knowledgeSearchEnabled: true })
    const result = await test.tool(FINALIZE_RESPONSE_TOOL_NAME).execute({
      kind, answer: 'How can I help?', sourceIds: [],
    }, test.execution)

    expect(result).toMatchObject({ kind, answer: 'How can I help?', citations: [], evidenceStatus: 'not_searched' })
    expect(test.searchKnowledge).not.toHaveBeenCalled()
    expect(test.concludeTurn).toHaveBeenCalledOnce()
  })

  it('allows limitation only after empty or failed retrieval', async () => {
    const test = harness(ACTIVE_TURN)
    apply(test.context, { knowledgeSearchEnabled: true })
    const args = { kind: 'limitation', answer: 'I could not find relevant information.', sourceIds: [] }
    const finalize = test.tool(FINALIZE_RESPONSE_TOOL_NAME)
    await expect(finalize.execute(args, test.execution)).rejects.toThrow(/empty or failed/)
    test.searchKnowledge.mockResolvedValueOnce([])
    const evidence = await test.tool().execute({ query: 'missing topic' }, test.execution) as KnowledgeSearchValue
    test.publishSearch(evidence)
    await test.beginRequest()
    await expect(finalize.execute(args, test.execution)).resolves.toMatchObject({ evidenceStatus: 'empty' })
  })

  it.each([
    ['KNOWLEDGE_ACCESS_DENIED', 'KNOWLEDGE_BACKEND_FAILURE'],
    ['KNOWLEDGE_BACKEND_FAILURE', 'KNOWLEDGE_ACCESS_DENIED'],
    ['KNOWLEDGE_SCOPE_VIOLATION', 'KNOWLEDGE_BACKEND_UNAVAILABLE'],
  ] satisfies [KnowledgeErrorCode, KnowledgeErrorCode][])('retains denied status across committed failures %s then %s', async (first, second) => {
    const test = harness(ACTIVE_TURN)
    apply(test.context, { knowledgeSearchEnabled: true })
    const empty = { evidence: [], outputTruncated: false }
    const args = { kind: 'limitation', answer: 'Access to the required knowledge was denied.', sourceIds: [] }
    const finalize = test.tool(FINALIZE_RESPONSE_TOOL_NAME)
    await test.beginRequest()
    for (const code of [first, second]) {
      test.searchKnowledge.mockRejectedValueOnce(new KnowledgeError('Controlled failure', code))
      await expect(test.tool().execute({ query: 'shipping' }, test.execution)).rejects.toMatchObject({ code })
      test.publishSearch(empty, true, code)
    }
    // Tool results from this request have not yet been observed by a model request.
    await expect(finalize.execute(args, test.execution)).rejects.toThrow(/empty or failed/)
    test.searchKnowledge.mockResolvedValueOnce([])
    const result = await test.tool().execute({ query: 'another query' }, test.execution) as KnowledgeSearchValue
    test.publishSearch(result)
    await test.beginRequest()
    await expect(finalize.execute(args, test.execution)).resolves.toMatchObject({ evidenceStatus: 'denied' })
  })

  it('keeps already visible evidence usable after a later denied search', async () => {
    const test = harness(ACTIVE_TURN)
    apply(test.context, { knowledgeSearchEnabled: true })
    const evidence = await test.tool().execute({ query: 'shipping' }, test.execution) as KnowledgeSearchValue
    test.publishSearch(evidence)
    test.searchKnowledge.mockRejectedValueOnce(new KnowledgeError('Access denied', 'KNOWLEDGE_ACCESS_DENIED'))
    await expect(test.tool().execute({ query: 'another query' }, test.execution)).rejects.toMatchObject({ code: 'KNOWLEDGE_ACCESS_DENIED' })
    test.publishSearch({ evidence: [], outputTruncated: false }, true, 'KNOWLEDGE_ACCESS_DENIED')
    await test.beginRequest()
    await expect(test.tool(FINALIZE_RESPONSE_TOOL_NAME).execute({
      kind: 'answer', answer: 'Found it.[[cite:K1]]', sourceIds: ['K1'],
    }, test.execution)).resolves.toMatchObject({ evidenceStatus: 'nonempty', citations: [{ citationId: 'K1' }] })
  })

  it('does not count a literal code example as a factual citation', async () => {
    const test = harness(ACTIVE_TURN)
    apply(test.context, { knowledgeSearchEnabled: true })
    const evidence = await test.tool().execute({ query: 'shipping' }, test.execution) as KnowledgeSearchValue
    test.publishSearch(evidence)
    await test.beginRequest()
    await expect(test.tool(FINALIZE_RESPONSE_TOOL_NAME).execute({
      kind: 'answer', answer: 'Example: `[[cite:K1]]`', sourceIds: ['K1'],
    }, test.execution)).rejects.toThrow(/must cite/)
    expect(test.concludeTurn).not.toHaveBeenCalled()
  })

  it('does not allow a search and its citation to be finalized in the same model request', async () => {
    const test = harness(ACTIVE_TURN)
    apply(test.context, { knowledgeSearchEnabled: true })
    await test.beginRequest()
    const evidence = await test.tool().execute({ query: 'shipping' }, test.execution) as KnowledgeSearchValue
    test.publishSearch(evidence)
    const args = { kind: 'answer', answer: 'Found it.[[cite:K1]]', sourceIds: ['K1'] }

    await expect(test.tool(FINALIZE_RESPONSE_TOOL_NAME).execute(args, test.execution))
      .rejects.toThrow(/visible before this model request/)
    await test.beginRequest()
    await expect(test.tool(FINALIZE_RESPONSE_TOOL_NAME).execute(args, test.execution))
      .resolves.toMatchObject({ kind: 'answer', answer: 'Found it.' })
  })

  it('never admits source metadata from a failed search result', async () => {
    const test = harness(ACTIVE_TURN)
    apply(test.context, { knowledgeSearchEnabled: true })
    const evidence = await test.tool().execute({ query: 'shipping' }, test.execution) as KnowledgeSearchValue
    test.publishSearch(evidence, true)
    await test.beginRequest()

    await expect(test.tool(FINALIZE_RESPONSE_TOOL_NAME).execute({
      kind: 'answer', answer: 'Unusable.[[cite:K1]]', sourceIds: ['K1'],
    }, test.execution)).rejects.toThrow(/visible before this model request/)
    expect(test.concludeTurn).not.toHaveBeenCalled()
  })

  it('bounds retrieval and corrective model steps', async () => {
    const test = harness(ACTIVE_TURN)
    apply(test.context, { knowledgeSearchEnabled: true, maxSearches: 1, maxModelCalls: 2 })
    await test.tool().execute({ query: 'shipping' }, test.execution)
    await expect(test.tool().execute({ query: 'again' }, test.execution))
      .rejects.toMatchObject({ code: 'ACX_TURN_BUDGET_EXCEEDED' })
    expect(test.searchKnowledge).toHaveBeenCalledOnce()

    const request = test.hook('agent/request')
    const stop = test.hook('agent/turn-stopping')
    const next = vi.fn(async () => undefined)
    await request({ agent: test.agent }, next)
    stop({ agent: test.agent }, vi.fn())
    expect(test.agent.steer).toHaveBeenCalledOnce()
    await request({ agent: test.agent }, next)
    expect(() => stop({ agent: test.agent }, vi.fn()))
      .toThrow(/validated final response/)
    await expect(request({ agent: test.agent }, next))
      .rejects.toMatchObject({ code: 'ACX_TURN_BUDGET_EXCEEDED' })
    expect(next).toHaveBeenCalledTimes(2)
  })

  it('fails closed without an authorized active turn and validates limits', async () => {
    const test = harness(undefined)
    apply(test.context, { knowledgeSearchEnabled: true })
    await expect(test.tool().execute(
      { query: 'shipping' },
      { agent: { status: 'running' }, signal: new AbortController().signal } as never,
    )).rejects.toMatchObject({ code: 'KNOWLEDGE_SCOPE_VIOLATION' })
    expect(test.searchKnowledge).not.toHaveBeenCalled()
    expect(() => Config({ maxResults: 0 })).toThrow()
  })

  it('formats empty evidence as an explicit successful no-answer result', () => {
    expect(formatKnowledgeSearchOutput({ evidence: [], outputTruncated: false })).toBe(
      'No knowledge evidence was found in the allowed knowledge bases. Do not invent an answer from absent evidence.',
    )
  })

  it('keeps standalone Agents Persona-only unless knowledge search is enabled', () => {
    const standalone = harness(ACTIVE_TURN)
    apply(standalone.context, { knowledgeSearchEnabled: false })
    expect(standalone.section).toHaveBeenCalledOnce()
    expect(() => standalone.tool()).toThrow('tool was not registered')

    const unavailable = harness(ACTIVE_TURN)
    Object.assign(unavailable.context.acxAgentRuntime, { hasBackend: false })
    apply(unavailable.context, { knowledgeSearchEnabled: true })
    expect(unavailable.section).toHaveBeenCalledOnce()
    expect(() => unavailable.tool()).toThrow('tool was not registered')
    expect(() => unavailable.preStep()({}, vi.fn()))
      .toThrow(/requires a registered ACX backend/)
  })
})
