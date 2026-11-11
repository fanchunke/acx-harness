/** Shared host service for ACX Agent composition and per-turn state. */

import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent, AgentSetup, AgentSetupCommit } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-system-prompt'
import {
  ACX_CUSTOMER_SUPPORT_PERSONA,
  ACX_CUSTOMER_SUPPORT_SECTION,
  renderPersona,
} from './persona.js'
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

interface TurnResolution {
  readonly turn: number
  readonly controller: AbortController
  readonly promise: Promise<AcxActiveTurn>
}

const PERSONA_VARIABLE = 'acx_persona'

/** Single-backend ACX Agent runtime shared by HTTP and Web hosts. */
export class AcxAgentRuntime extends Service {
  private setupProvider: AcxAgentRuntimeSetupProvider | undefined
  private readonly turnInputs = new WeakMap<Agent, Map<number, AcxAgentRuntimeTurnInput>>()
  private readonly boundTurns = new WeakMap<Agent, number>()
  private readonly resolutions = new WeakMap<Agent, TurnResolution>()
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
      this.clearTurn(agent, event.data.turn)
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
    const previousTurn = this.boundTurns.get(agent)
    if (previousTurn !== undefined && previousTurn !== turn) this.clearTurn(agent, previousTurn)
    inputs.set(turn, frozen)
    this.turnInputs.set(agent, inputs)
    this.boundTurns.set(agent, turn)
    this.sessionAgents.set(agent.session, agent)

    let active = true
    return () => {
      if (!active) return
      active = false
      if (inputs.get(turn) !== frozen) return
      this.clearTurn(agent, turn)
    }
  }

  /** Create the setup callback shared by every ACX host surface. */
  public createSetup(input: AcxAgentRuntimeSetupInput): AgentSetup {
    const binding = freezeBinding(input.binding)
    return async (agentCtx) => {
      agentCtx.on('system-prompt/assemble', async (_assembly, context, next) => {
        const { agent, signal } = context
        // Diagnostics have no turn signal; they must neither fetch configuration
        // nor use an active request's delegated authorization.
        if (agent === undefined || signal === undefined || agent.status !== 'running') return next()
        const turn = this.boundTurns.get(agent)
        if (turn === undefined) return next()

        const active = await this.resolveTurn(agentCtx, agent, binding, turn, signal)
        const assembly = await next()
        signal.throwIfAborted()
        if (this.activeTurns.get(agent) !== active) throw inactiveTurnError()
        const persona = active.context?.persona
        if (persona === undefined) return assembly
        if (!assembly.sections.some(section => section.name === ACX_CUSTOMER_SUPPORT_SECTION)) {
          throw new Error('acx-agent-runtime: dynamic Persona requires the ACX Agent contribution')
        }
        // DSH interpolates section templates once. Put backend-authored prose in
        // a variable so literal {{...}} in an App Persona is not interpreted.
        return {
          ...assembly,
          sections: assembly.sections.map(section => section.name === ACX_CUSTOMER_SUPPORT_SECTION
            ? { ...section, text: `{{${PERSONA_VARIABLE}}}` }
            : section),
          variables: {
            ...assembly.variables,
            [PERSONA_VARIABLE]: renderPersona(persona) || ACX_CUSTOMER_SUPPORT_PERSONA,
          },
        }
      })
      agentCtx.on('agent/pre-step', async ({ agent, turn, signal }, next) => {
        await this.resolveTurn(agentCtx, agent, binding, turn, signal)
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

  private resolveTurn(
    agentCtx: Context,
    agent: Agent,
    binding: AcxAppBinding,
    turn: number,
    signal: AbortSignal,
  ): Promise<AcxActiveTurn> {
    signal.throwIfAborted()
    const active = this.activeTurns.get(agent)
    if (active?.turn === turn) return Promise.resolve(active)
    const existing = this.resolutions.get(agent)
    if (existing?.turn === turn) return existing.promise
    if (existing !== undefined) this.clearTurn(agent, existing.turn)

    const turnInput = this.turnInputs.get(agent)?.get(turn)
    const backend = agentCtx.get(ACX_AGENT_BACKEND_SERVICE)
    if (backend !== undefined && turnInput === undefined) {
      throw new Error('acx-agent-runtime: backend resolution requires a bound ACX turn')
    }
    const controller = new AbortController()
    const forwardAbort = (): void => controller.abort(signal.reason)
    signal.addEventListener('abort', forwardAbort, { once: true })
    const resolution: TurnResolution = {
      turn,
      controller,
      promise: Promise.resolve().then(async () => {
        controller.signal.throwIfAborted()
        const userMetadata = turnInput?.userMetadata ?? EMPTY_USER_METADATA
        const access = turnInput?.access
        const context = backend === undefined
          ? undefined
          : await backend.resolveTurnContext(binding, Object.freeze({
              userMetadata,
              ...(access === undefined ? {} : { access }),
            }), controller.signal)
        controller.signal.throwIfAborted()
        if (this.resolutions.get(agent) !== resolution || agent.status !== 'running') {
          throw inactiveTurnError()
        }
        const resolved = Object.freeze({
          turn,
          binding,
          context,
          userMetadata,
          ...(access === undefined ? {} : { access }),
        })
        this.sessionAgents.set(agent.session, agent)
        this.activeTurns.set(agent, resolved)
        return resolved
      }).finally(() => signal.removeEventListener('abort', forwardAbort)),
    }
    this.resolutions.set(agent, resolution)
    return resolution.promise
  }

  private clearTurnInput(agent: Agent, turn: number): void {
    const inputs = this.turnInputs.get(agent)
    if (inputs === undefined) return
    inputs.delete(turn)
    if (inputs.size === 0) this.turnInputs.delete(agent)
  }

  private clearTurn(agent: Agent, turn: number): void {
    this.clearTurnInput(agent, turn)
    if (this.boundTurns.get(agent) === turn) this.boundTurns.delete(agent)
    if (this.activeTurns.get(agent)?.turn === turn) this.activeTurns.delete(agent)
    const resolution = this.resolutions.get(agent)
    if (resolution?.turn === turn) {
      this.resolutions.delete(agent)
      resolution.controller.abort(inactiveTurnError())
    }
  }

  private clearAgent(agent: Agent): void {
    this.turnInputs.delete(agent)
    this.boundTurns.delete(agent)
    this.activeTurns.delete(agent)
    const resolution = this.resolutions.get(agent)
    this.resolutions.delete(agent)
    resolution?.controller.abort(inactiveTurnError())
    if (this.sessionAgents.get(agent.session) === agent) {
      this.sessionAgents.delete(agent.session)
    }
  }
}

function inactiveTurnError(): DOMException {
  return new DOMException('ACX turn is no longer active', 'AbortError')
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

export { TurnEvidenceRegistry } from './evidence.js'
export { buildTurnResult, parseTurnResult, presentAnswer } from './response.js'
export type { AcxTurnResult, AcxCitation, AcxTokenUsage } from './response.js'
