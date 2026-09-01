/**
 * Shared ACX customer-support base persona for ACX agent runtimes.
 * The package contributes its own section name at the deployment-persona order
 * so hosts and presets can both mount it without colliding with the upstream
 * `deployment:persona` slot.
 * @module @acx/dsh-agent-runtime
 */

import type { Context } from '@deepseek-ai/cordis'
import type { AgentSetup, AgentSetupCommit } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-system-prompt'

/** Stable Cordis plugin name. */
export const name = 'acx-agent-runtime'

/** The prompt registry this runtime plugin contributes to. */
export const inject = ['systemPrompt']

/** ACX application surface requesting an Agent composition. */
export type AcxAgentRuntimeSurface = 'http' | 'web'

/** Trusted host input used to compose one unpublished Agent. */
export interface AcxAgentRuntimeSetupInput {
  /** Business session identity already authorized and bound by the host. */
  readonly sessionId: SessionId
  /** Host surface creating or resuming the Agent. */
  readonly surface: AcxAgentRuntimeSurface
  /** Cancellation signal for outbound bootstrap work. */
  readonly signal: AbortSignal
}

/** Provider that adds session-specific prompt, tools, and runtime policy. */
export interface AcxAgentRuntimeSetupProvider {
  /**
   * Compose one unpublished Agent from trusted host context.
   * @param agentCtx - Unpublished Agent scope receiving session-specific contributions.
   * @param input - Authorized session identity, surface, and cancellation signal.
   * @returns An optional publication commit for mutable provisioning.
   */
  setup(
    agentCtx: Context,
    input: AcxAgentRuntimeSetupInput,
  ): AgentSetupCommit | Promise<AgentSetupCommit | void> | void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Shared pre-publication composition entry used by every ACX host surface. */
    acxAgentRuntime: AcxAgentRuntime
  }
}

/**
 * Shared ACX Agent composition entry.
 *
 * The static customer-support persona remains usable without a provider for
 * standalone development. A control-plane integration registers exactly one
 * provider to resolve the session's pinned App configuration before the Agent
 * is published.
 */
export class AcxAgentRuntime {
  private provider: AcxAgentRuntimeSetupProvider | undefined

  /** Whether a dynamic session setup provider is currently registered. */
  public get hasSetupProvider(): boolean {
    return this.provider !== undefined
  }

  /**
   * Register the deployment's single dynamic setup provider.
   * @param provider - Provider resolving trusted session-specific composition.
   * @returns A disposer that removes this exact provider registration.
   */
  public registerSetupProvider(provider: AcxAgentRuntimeSetupProvider): () => void {
    if (this.provider !== undefined) {
      throw new Error('acx-agent-runtime: a session setup provider is already registered')
    }
    this.provider = provider
    return () => {
      if (this.provider === provider) this.provider = undefined
    }
  }

  /**
   * Create the Agent factory callback shared by HTTP and Web activation paths.
   * @param input - Authorized host context for the target session.
   * @returns An Agent setup callback evaluated before publication.
   */
  public createSetup(input: AcxAgentRuntimeSetupInput): AgentSetup {
    return (agentCtx) => this.provider?.setup(agentCtx, input)
  }
}

/** Canonical ACX customer-support base persona section name. */
export const ACX_CUSTOMER_SUPPORT_SECTION = 'acx:customer-support-persona'

/** Canonical ACX customer-support base persona text. */
export const ACX_CUSTOMER_SUPPORT_PERSONA =
  'You are an ACX customer-support agent. Help the customer clearly and accurately. Use only information and capabilities that are actually available. If required information is missing, say what is missing instead of inventing an answer. Never claim that an external action succeeded unless a tool result confirmed it.'

/**
 * Register the package-owned base persona section.
 * @param ctx - Cordis context mounting this runtime row.
 */
export function apply(ctx: Context): void {
  ctx.provide('acxAgentRuntime', new AcxAgentRuntime())
  ctx.effect(() => ctx.systemPrompt.section({
    name: ACX_CUSTOMER_SUPPORT_SECTION,
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA'),
    text: ACX_CUSTOMER_SUPPORT_PERSONA,
  }), 'acx-agent-runtime.persona')
}
