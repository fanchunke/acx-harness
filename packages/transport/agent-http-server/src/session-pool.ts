import type { Agent, AgentHandle, AgentOptions, AgentSetup } from '@deepseek-ai/dsh-agent'
import { SessionId, type SessionId as SessionIdValue } from '@deepseek-ai/dsh-session'
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'

export interface SessionPoolContext {
  readonly agents: {
    create(options: {
      sessionId: ReturnType<typeof SessionId>
      meta?: { cwd?: string }
      agentOptions?: AgentOptions
      signal?: AbortSignal
      setup?: AgentSetup
    }): Promise<AgentHandle>
    resume(options: {
      resumeSessionId: ReturnType<typeof SessionId>
      agentOptions?: AgentOptions
      signal?: AbortSignal
      setup?: AgentSetup
    }): Promise<AgentHandle>
    get(sessionId: ReturnType<typeof SessionId>): Agent | undefined
  }
  readonly agentDefaultModel: {
    currentSelection(): AgentOptions
  }
}

export interface SessionLease {
  agent(signal: AbortSignal): Promise<AgentHandle>
  release(): void
}

/** Host hook creating the shared runtime setup for one session activation. */
export interface SessionSetupFactory {
  /**
   * @param input - Session identity and request cancellation signal.
   * @returns The pre-publication Agent composition callback.
   */
  (input: { readonly sessionId: SessionIdValue; readonly signal: AbortSignal }): AgentSetup
}

/** Optional host integrations used while creating or resuming sessions. */
export interface SessionPoolOptions {
  /** Shared runtime setup factory; omitted only by transport-level unit tests. */
  readonly setup?: SessionSetupFactory
}

interface OwnedLease extends SessionLease {
  readonly sessionId: string
  released: boolean
}

export class SessionPool {
  private readonly activeLeases = new Map<string, OwnedLease>()
  private readonly handles = new Map<string, AgentHandle>()
  private readonly creations = new Map<string, Promise<AgentHandle>>()
  private closed = false

  constructor(
    private readonly ctx: SessionPoolContext,
    private readonly cwd: string,
    private readonly options: SessionPoolOptions = {},
  ) {}

  acquire(sessionId: string): SessionLease | undefined {
    if (this.closed || this.activeLeases.has(sessionId)) return undefined
    const lease: OwnedLease = {
      sessionId,
      released: false,
      agent: (signal) => this.handleFor(sessionId, signal),
      release: () => {
        if (lease.released) return
        lease.released = true
        if (this.activeLeases.get(sessionId) === lease) this.activeLeases.delete(sessionId)
      },
    }
    this.activeLeases.set(sessionId, lease)
    return lease
  }

  async dispose(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.activeLeases.clear()

    const pending = [
      ...this.creations.values(),
      ...[...this.handles.values()].map(handle => Promise.resolve(handle)),
    ]
    this.creations.clear()
    this.handles.clear()

    const resolved = await Promise.allSettled(pending)
    const owned = new Set<AgentHandle>()
    for (const result of resolved) {
      if (result.status === 'fulfilled') owned.add(result.value)
    }
    await Promise.allSettled([...owned].map(async (handle) => {
      await handle.dispose()
    }))
  }

  private handleFor(sessionId: string, signal: AbortSignal): Promise<AgentHandle> {
    if (this.closed) return Promise.reject(new Error('session pool is closed'))

    const cached = this.handles.get(sessionId)
    if (cached !== undefined && this.ctx.agents.get(SessionId(sessionId)) === cached.agent) {
      return Promise.resolve(cached)
    }
    if (cached !== undefined) this.handles.delete(sessionId)

    const pending = this.creations.get(sessionId)
    if (pending !== undefined) return pending

    const creation = this.createOrResume(sessionId, signal)
      .then((handle) => {
        if (!this.closed) this.handles.set(sessionId, handle)
        return handle
      })
      .finally(() => {
        this.creations.delete(sessionId)
      })
    this.creations.set(sessionId, creation)
    return creation
  }

  private async createOrResume(sessionId: string, signal: AbortSignal): Promise<AgentHandle> {
    const id = SessionId(sessionId)
    const selection = this.ctx.agentDefaultModel.currentSelection()
    const setup = this.options.setup?.({ sessionId: id, signal })
    try {
      return await this.ctx.agents.resume({
        resumeSessionId: id,
        agentOptions: selection,
        signal,
        ...setup === undefined ? {} : { setup },
      })
    } catch (error: unknown) {
      if (!(error instanceof SessionPersistenceNotFoundError)) throw error
      return this.ctx.agents.create({
        sessionId: id,
        meta: { cwd: this.cwd },
        agentOptions: selection,
        signal,
        ...setup === undefined ? {} : { setup },
      })
    }
  }
}
