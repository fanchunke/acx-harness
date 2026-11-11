import type { Agent, AgentHandle, AgentOptions, AgentSetup } from '@deepseek-ai/dsh-agent'
import { SessionId, type Session, type SessionId as SessionIdValue } from '@deepseek-ai/dsh-session'
import {
  SessionPersistenceNotFoundError,
  type SessionPersistence,
} from '@deepseek-ai/dsh-session-persistence'
import {
  SessionBindingStoreMismatchError,
  type SessionBindingStore,
} from './binding-store.js'
import type { AcxTurnBinding } from './protocol.js'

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
  readonly sessionPersistence: Pick<SessionPersistence, 'inspect'>
  readonly sessions: {
    /** Persist all accepted session events before dropping an idle Agent. */
    flush(session: Session): Promise<boolean>
  }
}

export interface SessionLease {
  /**
   * Resolve the Agent while this lease remains the active session owner.
   * @param signal - Cancellation for this caller's acquisition work.
   * @returns The owned Agent handle.
   * @throws When the lease was released or the pool began disposal.
   */
  agent(signal: AbortSignal): Promise<AgentHandle>
  /** Release this session owner and abort unfinished acquisition work. */
  release(): void
}

/** Raised when a non-HTTP producer is already driving the cached Agent. */
export class SessionAgentBusyError extends Error {
  /** Session whose cached Agent is not idle. */
  public readonly sessionId: string

  /**
   * @param sessionId - Session that is already running another producer's work.
   */
  public constructor(sessionId: string) {
    super(`session "${sessionId}" already has active Agent work`)
    this.name = 'SessionAgentBusyError'
    this.sessionId = sessionId
  }
}

/** Raised when one live DSH session receives a different ACX application identity. */
export class SessionBindingMismatchError extends Error {
  /** Session whose immutable ACX binding did not match. */
  public readonly sessionId: string

  /**
   * @param sessionId - Session that is already bound to another ACX identity.
   */
  public constructor(sessionId: string) {
    super(`session "${sessionId}" is already bound to another ACX identity`)
    this.name = 'SessionBindingMismatchError'
    this.sessionId = sessionId
  }
}

/** Raised when persisted DSH history predates a durable ACX identity claim. */
export class SessionBindingUnverifiedError extends Error {
  /** Session whose persisted history has no trusted ACX identity claim. */
  public readonly sessionId: string

  /**
   * @param sessionId - Persisted session that cannot be assigned implicitly.
   */
  public constructor(sessionId: string) {
    super(`session "${sessionId}" has no durable ACX identity binding`)
    this.name = 'SessionBindingUnverifiedError'
    this.sessionId = sessionId
  }
}

/** Host hook creating the shared runtime setup for one session activation. */
export interface SessionSetupFactory {
  /**
   * @param input - Session identity, immutable ACX binding, and request cancellation signal.
   * @returns The pre-publication Agent composition callback.
   */
  (input: {
    readonly sessionId: SessionIdValue
    readonly binding: AcxTurnBinding
    readonly signal: AbortSignal
  }): AgentSetup
}

/** Host integrations used while creating or resuming sessions. */
export interface SessionPoolOptions {
  /** Durable identity claims checked before any persisted model history is resumed. */
  readonly bindingStore: SessionBindingStore
  /** Shared runtime setup factory; omitted only by transport-level unit tests. */
  readonly setup?: SessionSetupFactory
  /** Cache target; active Agents may temporarily exceed it until their leases end. */
  readonly maxCachedSessions?: number
  /** How long an unleased, idle Agent can remain cached. */
  readonly idleTimeoutMs?: number
  /** Interval between idle-cache maintenance passes. */
  readonly sweepIntervalMs?: number
}

export const DEFAULT_MAX_CACHED_SESSIONS = 100
export const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 15 * 60_000
export const DEFAULT_SESSION_SWEEP_INTERVAL_MS = 60_000

const MAX_TIMER_MS = 2_147_483_647

interface OwnedLease extends SessionLease {
  readonly abort: AbortController
  readonly sessionId: string
  pendingAgentCalls: number
  released: boolean
}

type DurableBindingState = 'claimed' | 'existing'

export class SessionPool {
  private readonly activeLeases = new Map<string, OwnedLease>()
  private readonly agentCalls = new Set<Promise<AgentHandle>>()
  private readonly handles = new Map<string, AgentHandle>()
  private readonly creations = new Map<string, Promise<AgentHandle>>()
  private readonly bindings = new Map<string, AcxTurnBinding>()
  /** Insertion order tracks least recently released idle sessions. */
  private readonly idleSince = new Map<string, number>()
  private readonly evictions = new Map<string, Promise<void>>()
  private readonly disposals = new WeakMap<AgentHandle, Promise<void>>()
  private readonly maxCachedSessions: number
  private readonly idleTimeoutMs: number
  private readonly sweepTimer: ReturnType<typeof setInterval>
  private accepting = true
  private closed = false
  private disposal: Promise<void> | undefined

  constructor(
    private readonly ctx: SessionPoolContext,
    private readonly cwd: string,
    private readonly options: SessionPoolOptions,
  ) {
    this.maxCachedSessions = positiveInteger(
      options.maxCachedSessions ?? DEFAULT_MAX_CACHED_SESSIONS,
      'maxCachedSessions',
    )
    this.idleTimeoutMs = positiveInteger(
      options.idleTimeoutMs ?? DEFAULT_SESSION_IDLE_TIMEOUT_MS,
      'idleTimeoutMs',
    )
    const sweepIntervalMs = positiveInteger(
      options.sweepIntervalMs ?? DEFAULT_SESSION_SWEEP_INTERVAL_MS,
      'sweepIntervalMs',
      MAX_TIMER_MS,
    )
    this.sweepTimer = setInterval(() => {
      void this.trimCache()
    }, sweepIntervalMs)
    this.sweepTimer.unref()
  }

  acquire(
    sessionId: string,
    binding: AcxTurnBinding,
  ): SessionLease | undefined {
    if (!this.accepting) return undefined
    this.clearStaleSession(sessionId)

    const existingBinding = this.bindings.get(sessionId)
    if (existingBinding !== undefined && !bindingsEqual(existingBinding, binding)) {
      throw new SessionBindingMismatchError(sessionId)
    }
    // A lease cannot race the flush/dispose boundary of the previous cached Agent.
    if (this.activeLeases.has(sessionId) || this.evictions.has(sessionId)) return undefined

    const ownedBinding = existingBinding ?? freezeBinding(binding)
    this.bindings.set(sessionId, ownedBinding)
    const lease: OwnedLease = {
      abort: new AbortController(),
      sessionId,
      pendingAgentCalls: 0,
      released: false,
      agent: (signal) => this.agentForLease(lease, ownedBinding, signal),
      release: () => {
        if (lease.released) return
        lease.released = true
        lease.abort.abort(new Error(`session lease for "${sessionId}" was released`))
        this.finalizeReleasedLease(lease)
      },
    }
    this.activeLeases.set(sessionId, lease)
    this.idleSince.delete(sessionId)
    return lease
  }

  /** Stop admissions and maintenance without releasing existing session ownership. */
  stopAccepting(): void {
    this.accepting = false
    clearInterval(this.sweepTimer)
  }

  dispose(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal
    this.stopAccepting()
    this.closed = true
    // Publish the shared barrier before cancellation callbacks can re-enter disposal.
    this.disposal = Promise.resolve().then(() => this.disposeOwned())
    return this.disposal
  }

  private async disposeOwned(): Promise<void> {
    const leases = [...this.activeLeases.values()]
    const evictions = [...this.evictions.values()]
    const pending = [
      ...this.agentCalls,
      ...this.creations.values(),
    ]
    for (const lease of leases) {
      lease.released = true
      lease.abort.abort(new Error('session pool is closed'))
    }
    const resolved = await Promise.allSettled(pending)
    await Promise.allSettled(evictions)
    const owned = new Set(this.handles.values())
    for (const result of resolved) {
      if (result.status === 'fulfilled') owned.add(result.value)
    }
    const disposed = await Promise.allSettled([...owned].map(async (handle) => {
      handle.agent.cancel({ kind: 'disposed' })
      await handle.agent.whenIdle()
      if (!await this.ctx.sessions.flush(handle.agent.session)) {
        throw new Error('session persistence did not confirm the shutdown flush')
      }
      await this.disposeHandle(handle)
      for (const [sessionId, cached] of this.handles) {
        if (cached !== handle) continue
        this.handles.delete(sessionId)
        this.activeLeases.delete(sessionId)
        this.bindings.delete(sessionId)
        this.idleSince.delete(sessionId)
      }
    }))
    // Failed acquisitions own no handle, but a failed disposal must remain owned.
    for (const sessionId of this.activeLeases.keys()) {
      if (this.handles.has(sessionId)) continue
      this.activeLeases.delete(sessionId)
      this.bindings.delete(sessionId)
      this.idleSince.delete(sessionId)
    }
    if (disposed.some(result => result.status === 'rejected')) {
      throw new Error('session pool shutdown did not dispose all owned Agents')
    }
  }

  private agentForLease(
    lease: OwnedLease,
    binding: AcxTurnBinding,
    signal: AbortSignal,
  ): Promise<AgentHandle> {
    if (!this.ownsLease(lease)) {
      return Promise.reject(inactiveLeaseError(lease.sessionId))
    }

    lease.pendingAgentCalls += 1
    const operationSignal = AbortSignal.any([signal, lease.abort.signal])
    const operation = this.handleFor(lease.sessionId, binding, operationSignal)
      .then((handle) => {
        if (!this.ownsLease(lease)) throw inactiveLeaseError(lease.sessionId)
        return handle
      })
      .finally(() => {
        this.agentCalls.delete(operation)
        lease.pendingAgentCalls -= 1
        this.finalizeReleasedLease(lease)
      })
    this.agentCalls.add(operation)
    return operation
  }

  private async handleFor(
    sessionId: string,
    binding: AcxTurnBinding,
    signal: AbortSignal,
  ): Promise<AgentHandle> {
    if (this.closed) throw new Error('session pool is closed')

    const currentBinding = this.bindings.get(sessionId)
    if (currentBinding === undefined || !bindingsEqual(currentBinding, binding)) {
      throw new SessionBindingMismatchError(sessionId)
    }

    const durableBinding = await this.ensureDurableBinding(sessionId, binding, signal)
    if (this.closed) throw new Error('session pool is closed')

    const cached = this.handles.get(sessionId)
    if (cached !== undefined && this.ctx.agents.get(SessionId(sessionId)) === cached.agent) {
      if (cached.agent.status !== 'idle' || cached.agent.inbox.hasPending) {
        throw new SessionAgentBusyError(sessionId)
      }
      return cached
    }
    if (cached !== undefined) {
      this.handles.delete(sessionId)
      this.idleSince.delete(sessionId)
    }

    const pending = this.creations.get(sessionId)
    if (pending !== undefined) return pending

    const creation = this.createOrResume(
      sessionId,
      binding,
      durableBinding,
      signal,
    )
      .then((handle) => {
        // A late creation still belongs to this pool until shutdown disposes it.
        this.handles.set(sessionId, handle)
        return handle
      })
      .finally(() => {
        this.creations.delete(sessionId)
        this.clearUnownedBinding(sessionId)
      })
    this.creations.set(sessionId, creation)
    return creation
  }

  private async ensureDurableBinding(
    sessionId: string,
    binding: AcxTurnBinding,
    signal: AbortSignal,
  ): Promise<DurableBindingState> {
    const stored = await this.options.bindingStore.lookup(sessionId)
    if (stored !== undefined) {
      if (!bindingsEqual(stored, binding)) throw new SessionBindingMismatchError(sessionId)
      return 'existing'
    }

    try {
      await this.ctx.sessionPersistence.inspect(SessionId(sessionId), signal)
    } catch (error: unknown) {
      if (!(error instanceof SessionPersistenceNotFoundError)) throw error
      try {
        const result = await this.options.bindingStore.claim(sessionId, binding)
        return result === 'created' ? 'claimed' : 'existing'
      } catch (claimError: unknown) {
        if (claimError instanceof SessionBindingStoreMismatchError) {
          throw new SessionBindingMismatchError(sessionId)
        }
        throw claimError
      }
    }

    // Another process may have published the claim while inspection ran.
    const raced = await this.options.bindingStore.lookup(sessionId)
    if (raced !== undefined) {
      if (!bindingsEqual(raced, binding)) throw new SessionBindingMismatchError(sessionId)
      return 'existing'
    }
    throw new SessionBindingUnverifiedError(sessionId)
  }

  private async createOrResume(
    sessionId: string,
    binding: AcxTurnBinding,
    durableBinding: DurableBindingState,
    signal: AbortSignal,
  ): Promise<AgentHandle> {
    const id = SessionId(sessionId)
    const selection = this.ctx.agentDefaultModel.currentSelection()
    const setup = this.options.setup?.({
      sessionId: id,
      binding,
      signal,
    })
    if (durableBinding === 'claimed') {
      return this.ctx.agents.create({
        sessionId: id,
        meta: { cwd: this.cwd },
        agentOptions: selection,
        signal,
        ...setup === undefined ? {} : { setup },
      })
    }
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

  private clearStaleSession(sessionId: string): void {
    if (!this.accepting) return
    if (this.activeLeases.has(sessionId)
      || this.creations.has(sessionId)
      || this.evictions.has(sessionId)) return

    const cached = this.handles.get(sessionId)
    if (cached === undefined) {
      this.bindings.delete(sessionId)
      this.idleSince.delete(sessionId)
      return
    }
    if (this.ctx.agents.get(SessionId(sessionId)) === cached.agent) return

    this.handles.delete(sessionId)
    this.bindings.delete(sessionId)
    this.idleSince.delete(sessionId)
  }

  private clearUnownedBinding(sessionId: string): void {
    if (
      this.activeLeases.has(sessionId)
      || this.creations.has(sessionId)
      || this.handles.has(sessionId)
      || this.evictions.has(sessionId)
    ) return
    this.bindings.delete(sessionId)
  }

  private ownsLease(lease: OwnedLease): boolean {
    return !this.closed
      && !lease.released
      && this.activeLeases.get(lease.sessionId) === lease
  }

  private finalizeReleasedLease(lease: OwnedLease): void {
    if (this.closed) return
    if (!lease.released || lease.pendingAgentCalls !== 0) return
    if (this.activeLeases.get(lease.sessionId) === lease) {
      this.activeLeases.delete(lease.sessionId)
    }
    this.clearUnownedBinding(lease.sessionId)
    const handle = this.handles.get(lease.sessionId)
    if (handle !== undefined && this.canEvict(lease.sessionId, handle)) {
      this.idleSince.delete(lease.sessionId)
      this.idleSince.set(lease.sessionId, Date.now())
    }
    void this.trimCache()
  }

  private canEvict(sessionId: string, handle: AgentHandle): boolean {
    return !this.activeLeases.has(sessionId)
      && !this.creations.has(sessionId)
      && this.ctx.agents.get(SessionId(sessionId)) === handle.agent
      && handle.agent.status === 'idle'
      && !handle.agent.inbox.hasPending
  }

  private async trimCache(): Promise<void> {
    if (!this.accepting) return
    const now = Date.now()
    for (const [sessionId, handle] of this.handles) {
      if (this.evictions.has(sessionId)) continue
      this.clearStaleSession(sessionId)
      if (!this.handles.has(sessionId)) continue
      if (!this.canEvict(sessionId, handle)) {
        this.idleSince.delete(sessionId)
      } else if (!this.idleSince.has(sessionId)) {
        this.idleSince.set(sessionId, now)
      }
    }

    let retained = this.handles.size - this.evictions.size
    const pending: Promise<void>[] = []
    for (const [sessionId, since] of this.idleSince) {
      const handle = this.handles.get(sessionId)
      if (handle === undefined || this.evictions.has(sessionId)) continue
      if (!this.canEvict(sessionId, handle)) continue
      if (now - since < this.idleTimeoutMs && retained <= this.maxCachedSessions) continue

      retained -= 1
      // Defer work until the reservation is visible to acquire() and other passes.
      const eviction = Promise.resolve()
        .then(() => this.evictIdle(sessionId, handle))
        .catch(() => {
          // A failed flush/disposal keeps the handle owned for a later attempt.
        })
        .finally(() => {
          this.evictions.delete(sessionId)
          this.clearStaleSession(sessionId)
          this.clearUnownedBinding(sessionId)
        })
      this.evictions.set(sessionId, eviction)
      pending.push(eviction)
    }
    await Promise.allSettled(pending)
  }

  private async evictIdle(sessionId: string, handle: AgentHandle): Promise<void> {
    if (!this.accepting || !this.canEvict(sessionId, handle)) return
    if (!await this.ctx.sessions.flush(handle.agent.session)) return
    // External producers can have queued work while the persistence barrier awaited.
    if (!this.accepting || !this.canEvict(sessionId, handle)) return
    await this.disposeHandle(handle)
    if (this.handles.get(sessionId) === handle) {
      this.handles.delete(sessionId)
      this.idleSince.delete(sessionId)
      this.bindings.delete(sessionId)
    }
  }

  private disposeHandle(handle: AgentHandle): Promise<void> {
    const pending = this.disposals.get(handle)
    if (pending !== undefined) return pending
    let disposal: Promise<void>
    try {
      disposal = Promise.resolve(handle.dispose())
    } catch (error: unknown) {
      disposal = Promise.reject(error)
    }
    this.disposals.set(handle, disposal)
    return disposal
  }
}

function positiveInteger(value: number, name: string, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new TypeError(`session pool ${name} must be an integer from 1 through ${maximum}`)
  }
  return value
}

function inactiveLeaseError(sessionId: string): Error {
  return new Error(`session lease for "${sessionId}" is no longer active`)
}

function freezeBinding(binding: AcxTurnBinding): AcxTurnBinding {
  return Object.freeze({
    tenantId: binding.tenantId,
    appId: binding.appId,
    userId: binding.userId,
    channel: binding.channel,
  })
}

function bindingsEqual(left: AcxTurnBinding, right: AcxTurnBinding): boolean {
  return left.tenantId === right.tenantId
    && left.appId === right.appId
    && left.userId === right.userId
    && left.channel === right.channel
}
