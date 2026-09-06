import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { describe, expect, it, vi } from 'vitest'
import {
  apply,
  Config,
  formatKnowledgeSearchOutput,
  inject,
  name,
  renderPersona,
} from '../src/agent.js'

function harness(activeTurn: unknown) {
  let tool: ToolDefinition | undefined
  let preStep: ((event: unknown, next: () => unknown) => unknown) | undefined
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
  ] as never)
  const section = vi.fn()
  const context = {
    acxAgentRuntime: {
      hasBackend: true,
      currentTurnFor: vi.fn(() => activeTurn),
      searchKnowledge,
    },
    systemPrompt: { section, getSectionOrder: vi.fn(() => 2_000) },
    tools: {
      register: vi.fn((definition: ToolDefinition) => {
        tool = definition
        return vi.fn()
      }),
    },
    get: vi.fn((service: string) => service === 'acxAgentBackend'
      && context.acxAgentRuntime.hasBackend ? {} : undefined),
    inject: vi.fn((_services: string[], callback: (injected: Context) => void) => {
      if (context.acxAgentRuntime.hasBackend) callback(context as unknown as Context)
      return {} as never
    }),
    on: vi.fn((event: string, listener: (payload: unknown, next: () => unknown) => unknown) => {
      if (event === 'agent/pre-step') preStep = listener
      return vi.fn()
    }),
  }
  return {
    context: context as unknown as Context,
    searchKnowledge,
    section,
    preStep: () => {
      if (preStep === undefined) throw new Error('pre-step guard was not registered')
      return preStep
    },
    tool: () => {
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

    const metadata = test.tool().output.presentationMeta?.(
      { query: 'How long does shipping take?' },
      value as never,
    )
    const serialized = JSON.stringify(metadata)
    expect(serialized).toContain('Shipping guide')
    expect(serialized).not.toContain('😀ab')
    expect(serialized).not.toContain('delegated-secret')
    expect(serialized).not.toContain('revision')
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
