import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createScope, type ScopeKey } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt, { renderContextSnapshot, renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import * as AgentRuntime from '../src/index.js'

function plugin() {
  return {
    name: AgentRuntime.name,
    inject: AgentRuntime.inject,
    apply: AgentRuntime.apply,
  }
}

async function harness(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, { persona: '' })
  return ctx
}

describe('ACX agent runtime persona', () => {
  it('mounts globally and assembles the canonical ACX customer-support persona section', async () => {
    const ctx = await harness()
    await ctx.plugin(plugin())

    const assembly = await ctx.systemPrompt.assemble()
    expect(assembly.sections.find(section => section.name === AgentRuntime.ACX_CUSTOMER_SUPPORT_SECTION))
      .toEqual({
        name: AgentRuntime.ACX_CUSTOMER_SUPPORT_SECTION,
        text: AgentRuntime.ACX_CUSTOMER_SUPPORT_PERSONA,
      })
    expect(renderPrompt(assembly)).toContain(AgentRuntime.ACX_CUSTOMER_SUPPORT_PERSONA)
  })

  it('stays composable for preset-scoped mounts, later sections, and runtime context', async () => {
    const ctx = await harness()
    const scope: ScopeKey = { agent: 'support-1' }
    ctx.systemPrompt.section({
      name: 'policy:handoff',
      order: 100,
      text: 'Escalate to a human when policy requires it.',
    })
    ctx.systemPrompt.context({
      name: 'queue:status',
      order: 100,
      text: 'Current queue: billing',
    })

    await createScope(ctx, scope).ctx.plugin(plugin())

    const assembly = await ctx.systemPrompt.assemble({ scope })
    expect(assembly.sections.map(section => section.name)).toEqual([
      'harness:identity',
      AgentRuntime.ACX_CUSTOMER_SUPPORT_SECTION,
      'deployment:persona',
      'policy:handoff',
    ])
    expect(renderPrompt(assembly)).toContain(AgentRuntime.ACX_CUSTOMER_SUPPORT_PERSONA)
    expect(renderPrompt(assembly)).toContain('Escalate to a human when policy requires it.')
    expect(renderContextSnapshot(assembly)).toContain('Current queue: billing')
  })
})

describe('ACX agent runtime setup', () => {
  it('uses one provider for HTTP and Web pre-publication composition', async () => {
    const ctx = await harness()
    await ctx.plugin(plugin())
    const provider = { setup: vi.fn() }
    const dispose = ctx.acxAgentRuntime.registerSetupProvider(provider)
    const signal = new AbortController().signal
    const input = {
      sessionId: SessionId('1987654321098765432'),
      signal,
      surface: 'http' as const,
    }
    const agentCtx = new Context()

    await ctx.acxAgentRuntime.createSetup(input)(agentCtx)

    expect(ctx.acxAgentRuntime.hasSetupProvider).toBe(true)
    expect(provider.setup).toHaveBeenCalledWith(agentCtx, input)
    expect(() => ctx.acxAgentRuntime.registerSetupProvider({ setup: vi.fn() }))
      .toThrow(/already registered/)

    dispose()
    expect(ctx.acxAgentRuntime.hasSetupProvider).toBe(false)
  })
})
