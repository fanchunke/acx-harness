/** Shared host service for ACX Agent composition and per-turn state. */

import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent, AgentSetup, AgentSetupCommit } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  KnowledgeError,
  type AcxAgentBackend,
  type AcxAppBinding,
  type AcxBackendAccess,
  type AcxTurnContext,
  type AcxTurnResolutionInput,
  type AcxUserMetadata,
  type KnowledgeChunk,
  type KnowledgeSearchContext,
  type KnowledgeSearchRequest,
} from './types.js'

export {
  AppId,
  KnowledgeBaseId,
  KnowledgeChunkId,
  KnowledgeDocumentId,
  TaskSopId,
  TenantId,
  UserId,
} from './brand.js'
export { KnowledgeError } from './types.js'
export type {
  AcxAgentBackend,
  AcxApp,
  AcxAppBinding,
  AcxBackendAccess,
  AcxConversationMode,
  AcxKnowledgeBase,
  AcxPersona,
  AcxRequiredTagGroup,
  AcxSelectionPolicy,
  AcxSelectionSchedule,
  AcxTurnContext,
  AcxTurnResolutionInput,
  AcxUserMetadata,
  AcxWeekday,
  KnowledgeChunk,
  KnowledgeErrorCode,
  KnowledgeSearchContext,
  KnowledgeSearchRequest,
  TaskActionDescriptor,
  TaskSop,
} from './types.js'

/** Stable Cordis plugin name. */
export const name = 'acx-agent-runtime'

/** Cordis service published for the active ACX backend implementation. */
export const ACX_AGENT_BACKEND_SERVICE = 'acxAgentBackend'

/** The runtime Service Definition has no prerequisite service. */
export const inject: readonly string[] = []

/** Host surface requesting one Agent composition. */
export type AcxAgentRuntimeSurface = 'http' | 'web'

/** Ephemeral ingress values assigned to one exact Agent turn. */
export interface AcxAgentRuntimeTurnInput extends AcxTurnResolutionInput {}

/** Operational state fixed for the currently active Agent turn. */
export interface AcxActiveTurn {
  readonly turn: number
  readonly binding: AcxAppBinding
  readonly context: AcxTurnContext | undefined
  readonly userMetadata: AcxUserMetadata
  readonly access?: AcxBackendAccess
}

/** Trusted host input used to compose one unpublished Agent. */
export interface AcxAgentRuntimeSetupInput {
  readonly binding: AcxAppBinding
  readonly sessionId: SessionId
  readonly surface: AcxAgentRuntimeSurface
  readonly signal: AbortSignal
}

/** Provider that adds session-specific prompt, tools, and runtime policy. */
export interface AcxAgentRuntimeSetupProvider {
  /** Compose one unpublished Agent from trusted host context. */
  setup(
    agentCtx: Context,
    input: AcxAgentRuntimeSetupInput,
  ): AgentSetupCommit | Promise<AgentSetupCommit | void> | void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Shared ACX Agent composition and backend service. */
    acxAgentRuntime: AcxAgentRuntime
    /** Deployment-selected backend implementation and readiness dependency. */
    acxAgentBackend: AcxAgentBackend
  }
}

const EMPTY_USER_METADATA: AcxUserMetadata = Object.freeze({})
const EMPTY_CHUNKS: readonly KnowledgeChunk[] = Object.freeze([])

/** Single-backend ACX Agent runtime shared by HTTP and Web hosts. */
export class AcxAgentRuntime extends Service {
  private setupProvider: AcxAgentRuntimeSetupProvider | undefined
  private readonly turnInputs = new WeakMap<Agent, Map<number, AcxAgentRuntimeTurnInput>>()
  private readonly activeTurns = new WeakMap<Agent, AcxActiveTurn>()
  private readonly sessionAgents = new WeakMap<Agent['session'], Agent>()

  /** Register the service as `ctx.acxAgentRuntime`. */
  public constructor(ctx: Context) {
    super(ctx, 'acxAgentRuntime')
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') this.clearAgent(agent)
    })
    ctx.on('agent/disposed', ({ agent }) => this.clearAgent(agent))
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'turn/end') return
      const agent = this.sessionAgents.get(session)
      if (agent === undefined) return
      this.clearTurnInput(agent, event.data.turn)
      if (this.activeTurns.get(agent)?.turn === event.data.turn) {
        this.activeTurns.delete(agent)
      }
    })
  }

  /** Whether a deployment backend is registered. */
  public get hasBackend(): boolean {
    return this.ctx.get(ACX_AGENT_BACKEND_SERVICE) !== undefined
  }

  /** Whether a dynamic Agent setup provider is registered. */
  public get hasSetupProvider(): boolean {
    return this.setupProvider !== undefined
  }

  /** Register the deployment's single ACX backend adapter. */
  public registerBackend(backend: AcxAgentBackend): () => void {
    if (this.ctx.get(ACX_AGENT_BACKEND_SERVICE, false) !== undefined) {
      throw new Error('acx-agent-runtime: a backend is already registered')
    }
    const dispose = this.ctx.provide(ACX_AGENT_BACKEND_SERVICE, backend)
    return () => void dispose()
  }

  /** Register one optional session-specific composition provider. */
  public registerSetupProvider(provider: AcxAgentRuntimeSetupProvider): () => void {
    if (this.setupProvider !== undefined) {
      throw new Error('acx-agent-runtime: a session setup provider is already registered')
    }
    const dispose = this.ctx.effect(() => {
      this.setupProvider = provider
      return () => {
        if (this.setupProvider === provider) this.setupProvider = undefined
      }
    }, 'acx-agent-runtime.registerSetupProvider()')
    return () => void dispose()
  }

  /** Bind trusted ingress values to one turn already claimed by the Agent. */
  public bindTurnInput(
    agent: Agent,
    turn: number,
    input: AcxAgentRuntimeTurnInput,
  ): () => void {
    const frozen = freezeTurnInput(input)
    const inputs = this.turnInputs.get(agent) ?? new Map<number, AcxAgentRuntimeTurnInput>()
    if (inputs.has(turn)) {
      throw new Error(`acx-agent-runtime: turn ${turn} already has bound ingress input`)
    }
    inputs.set(turn, frozen)
    this.turnInputs.set(agent, inputs)
    this.sessionAgents.set(agent.session, agent)

    let active = true
    return () => {
      if (!active) return
      active = false
      if (inputs.get(turn) !== frozen) return
      inputs.delete(turn)
      if (inputs.size === 0) this.turnInputs.delete(agent)
    }
  }

  /** Create the setup callback shared by every ACX host surface. */
  public createSetup(input: AcxAgentRuntimeSetupInput): AgentSetup {
    const binding = freezeBinding(input.binding)
    return async (agentCtx) => {
      agentCtx.on('agent/pre-step', async ({ agent, turn, signal }, next) => {
        if (this.activeTurns.get(agent)?.turn !== turn) {
          const turnInput = this.takeTurnInput(agent, turn)
          const userMetadata = turnInput?.userMetadata ?? EMPTY_USER_METADATA
          const access = turnInput?.access
          const backend = this.ctx.get(ACX_AGENT_BACKEND_SERVICE)
          const context = backend === undefined
            ? undefined
            : await backend.resolveTurnContext(
                binding,
                Object.freeze({
                  userMetadata,
                  ...(access === undefined ? {} : { access }),
                }),
                signal,
              )
          this.sessionAgents.set(agent.session, agent)
          this.activeTurns.set(agent, Object.freeze({
            turn,
            binding,
            context,
            userMetadata,
            ...(access === undefined ? {} : { access }),
          }))
        }
        return next()
      })
      return this.setupProvider?.setup(agentCtx, input)
    }
  }

  /** Return the business context resolved for an exact Agent turn. */
  public turnContextFor(agent: Agent, turn: number): AcxTurnContext | undefined {
    const active = this.activeTurns.get(agent)
    return active?.turn === turn ? active.context : undefined
  }

  /** Return the currently running turn and its ephemeral trusted input. */
  public currentTurnFor(agent: Agent): AcxActiveTurn | undefined {
    if (agent.status !== 'running') return undefined
    return this.activeTurns.get(agent)
  }

  /** Search through the registered backend while enforcing the turn allowlist. */
  public async searchKnowledge(
    request: KnowledgeSearchRequest,
    context: KnowledgeSearchContext,
    signal: AbortSignal,
  ): Promise<readonly KnowledgeChunk[]> {
    if (context.allowedKnowledgeBaseIds.length === 0) return EMPTY_CHUNKS
    const backend = this.ctx.get(ACX_AGENT_BACKEND_SERVICE)
    if (backend === undefined) {
      throw new KnowledgeError('no ACX backend is registered', 'KNOWLEDGE_BACKEND_UNAVAILABLE')
    }
    const chunks = await backend.searchKnowledge(request, context, signal)
    const allowed = new Set<string>(context.allowedKnowledgeBaseIds)
    for (const chunk of chunks) {
      if (!allowed.has(chunk.knowledgeBaseId)) {
        throw new KnowledgeError(
          'ACX backend returned a chunk outside the turn allowlist',
          'KNOWLEDGE_SCOPE_VIOLATION',
        )
      }
    }
    return chunks
  }

  private takeTurnInput(agent: Agent, turn: number): AcxAgentRuntimeTurnInput | undefined {
    const inputs = this.turnInputs.get(agent)
    const input = inputs?.get(turn)
    if (input === undefined) return undefined
    this.clearTurnInput(agent, turn)
    return input
  }

  private clearTurnInput(agent: Agent, turn: number): void {
    const inputs = this.turnInputs.get(agent)
    if (inputs === undefined) return
    inputs.delete(turn)
    if (inputs.size === 0) this.turnInputs.delete(agent)
  }

  private clearAgent(agent: Agent): void {
    this.turnInputs.delete(agent)
    this.activeTurns.delete(agent)
    if (this.sessionAgents.get(agent.session) === agent) {
      this.sessionAgents.delete(agent.session)
    }
  }
}

function freezeBinding(binding: AcxAppBinding): AcxAppBinding {
  return Object.freeze({
    tenantId: binding.tenantId,
    appId: binding.appId,
    userId: binding.userId,
    channel: binding.channel,
  })
}

function freezeTurnInput(input: AcxAgentRuntimeTurnInput): AcxAgentRuntimeTurnInput {
  const access = input.access === undefined
    ? undefined
    : Object.freeze({ authorization: input.access.authorization })
  return Object.freeze({
    userMetadata: Object.freeze({ ...input.userMetadata }),
    ...(access === undefined ? {} : { access }),
  })
}

/** Register the host-plane runtime service. */
export function apply(ctx: Context): void {
  new AcxAgentRuntime(ctx)
}
