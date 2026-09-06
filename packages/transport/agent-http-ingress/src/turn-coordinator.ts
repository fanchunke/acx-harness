import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { AcxAgentRuntime, AcxAgentRuntimeTurnInput } from '@acx/dsh-agent-runtime'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent, TurnEndReason } from '@deepseek-ai/dsh-session'

export type TurnFailureCode =
  | 'TURN_ABORTED'
  | 'TURN_BLOCKED'
  | 'TURN_ERROR'
  | 'TURN_MAX_TOKENS'
  | 'TURN_INTERRUPTED'
  | 'PERSISTENCE_ERROR'
  | 'INTERNAL_ERROR'

export interface TurnRequest {
  requestId: string
  sessionId: string
  message: string
}

export type TurnStreamEvent =
  | { event: 'turn.accepted'; data: { requestId: string; sessionId: string; turnId: number } }
  | { event: 'assistant.delta'; data: { text: string } }
  | { event: 'turn.completed'; data: { reason: 'completed' } }
  | { event: 'turn.failed'; data: { code: TurnFailureCode; message: string; retryable: boolean } }

export interface SseWriter {
  send(event: TurnStreamEvent): Promise<void>
  drain(): Promise<void>
  end(): Promise<void>
  /** Force the transport closed so shutdown never depends on client drain. */
  abort(): void
}

export interface TurnCoordinatorContext {
  readonly acxAgentRuntime: Pick<AcxAgentRuntime, 'bindTurnInput'>
  readonly sessions: {
    flush(session: Session): Promise<boolean>
  }
  on(
    event: 'agent/inbox/claimed',
    listener: (payload: { agent: Agent; message: UserMessage; turn: number }) => void,
  ): () => void
  on(
    event: 'agent/inbox/discarded',
    listener: (payload: { agent: Agent; message: UserMessage }) => void,
  ): () => void
  on(
    event: 'agent/disposed',
    listener: (payload: { agent: Agent }) => void,
  ): () => void
  on(
    event: 'session/event',
    listener: (session: Session, event: SessionEvent) => void,
  ): () => void
}

interface ActiveTurn {
  readonly handle: AgentHandle
  readonly request: TurnRequest
  readonly writer: SseWriter
  readonly signal: AbortSignal
  readonly message: UserMessage
  readonly turnInput: AcxAgentRuntimeTurnInput
  readonly bufferedEvents: SessionEvent[]
  readonly closed: Deferred<void>
  readonly turnEnded: Deferred<TurnEndReason>
  turnId?: number
  closing: Promise<void> | undefined
  replaying: Promise<void> | undefined
  flushing: Promise<boolean> | undefined
  sendTail: Promise<void>
  cleanedUp: boolean
  transportFailed: boolean
  abortListener: (() => void) | undefined
  releaseTurnInput: (() => void) | undefined
}

const PERSISTENCE_FAILURE: TurnStreamEvent = {
  event: 'turn.failed',
  data: { code: 'PERSISTENCE_ERROR', message: 'session persistence is unavailable', retryable: false },
}

const INTERNAL_FAILURE: TurnStreamEvent = {
  event: 'turn.failed',
  data: { code: 'INTERNAL_ERROR', message: 'turn failed unexpectedly', retryable: false },
}

export class TurnCoordinator {
  private readonly activeByAgent = new Map<Agent, ActiveTurn>()
  private readonly activeBySession = new Map<Session, ActiveTurn>()
  private readonly disposeClaimed: () => void
  private readonly disposeDiscarded: () => void
  private readonly disposeAgent: () => void
  private readonly disposeSession: () => void
  private closed = false

  constructor(private readonly ctx: TurnCoordinatorContext) {
    this.disposeClaimed = ctx.on('agent/inbox/claimed', (payload) => {
      const active = this.activeByAgent.get(payload.agent)
      if (active === undefined || active.message.id !== payload.message.id || active.turnId !== undefined) return
      active.turnId = payload.turn
      active.releaseTurnInput = this.ctx.acxAgentRuntime.bindTurnInput(
        payload.agent,
        payload.turn,
        active.turnInput,
      )
      active.replaying = this.acceptAndReplay(active, payload.turn)
        .catch((error: unknown) => {
          this.handleTransportFailure(active, error)
          this.consumeBufferedTurnEnds(active)
        })
        .finally(() => {
          active.replaying = undefined
          const trailing = active.bufferedEvents.splice(0)
          for (const event of trailing) {
            this.settleDetached(active, this.processSessionEvent(active, event))
          }
        })
    })
    this.disposeDiscarded = ctx.on('agent/inbox/discarded', ({ agent, message }) => {
      const active = this.activeByAgent.get(agent)
      if (active === undefined || active.message.id !== message.id || active.turnId !== undefined) return
      this.settleDetached(active, this.closeActive(active, 'discarded'))
    })
    this.disposeAgent = ctx.on('agent/disposed', ({ agent }) => {
      const active = this.activeByAgent.get(agent)
      if (active === undefined) return
      active.turnEnded.resolve({ kind: 'aborted', reason: { kind: 'disposed' } })
      this.settleDetached(active, this.closeActive(active, 'agent-disposed'))
    })
    this.disposeSession = ctx.on('session/event', (session, event) => {
      const active = this.activeBySession.get(session)
      if (active === undefined) return
      if (active.turnId === undefined) return
      if (active.replaying !== undefined) {
        active.bufferedEvents.push(event)
        return
      }
      this.settleDetached(active, this.processSessionEvent(active, event))
    })
  }

  async run(
    handle: AgentHandle,
    request: TurnRequest,
    writer: SseWriter,
    signal: AbortSignal,
    turnInput: AcxAgentRuntimeTurnInput,
  ): Promise<void> {
    if (this.closed) throw new Error('turn coordinator is closed')
    const message = createUserMessage({
      content: [{ type: 'text', text: request.message }],
      source: { kind: 'user' },
    })
    const active: ActiveTurn = {
      handle,
      request,
      writer,
      signal,
      message,
      turnInput,
      bufferedEvents: [],
      closed: deferred<void>(),
      turnEnded: deferred<TurnEndReason>(),
      closing: undefined,
      replaying: undefined,
      flushing: undefined,
      sendTail: Promise.resolve(),
      cleanedUp: false,
      transportFailed: false,
      abortListener: undefined,
      releaseTurnInput: undefined,
    }
    const onAbort = () => { this.settleDetached(active, this.closeActive(active, 'signal')) }
    active.abortListener = () => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    this.activeByAgent.set(handle.agent, active)
    this.activeBySession.set(handle.agent.session, active)

    try {
      if (signal.aborted) {
        await this.closeActive(active, 'signal')
        return
      }
      handle.agent.followup(message)
      const outcome = await Promise.race([
        active.turnEnded.promise.then(reason => ({ kind: 'turn-ended' as const, reason })),
        active.closed.promise.then(() => ({ kind: 'closed' as const })),
      ])
      if (outcome.kind === 'closed') return

      await writer.drain()
      if (active.closing !== undefined) {
        await active.closed.promise
        return
      }

      const participated = await this.safeFlush(active)
      if (active.closing !== undefined) {
        await active.closed.promise
        return
      }

      if (!participated) await this.send(active, PERSISTENCE_FAILURE)
      else if (outcome.reason.kind === 'completed') {
        await this.send(active, { event: 'turn.completed', data: { reason: 'completed' } })
      } else {
        await this.send(active, failureEvent(outcome.reason))
      }
      await writer.end()
    } catch (error: unknown) {
      if (active.closing !== undefined) {
        await active.closed.promise
        return
      }
      await this.send(active, failureEventForUnexpected(error))
      await writer.end()
    } finally {
      this.cleanup(active)
    }
  }

  async dispose(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const activeTurns = [...this.activeByAgent.values()]
    for (const active of activeTurns) {
      active.transportFailed = true
      try {
        active.writer.abort()
      } catch {
        // A writer abort failure cannot skip Agent and persistence teardown.
      }
    }
    const closing = activeTurns.map(active => this.closeActive(active, 'dispose'))
    try {
      for (const active of activeTurns) {
        if (active.turnId === undefined) continue
        try {
          active.handle.agent.cancel({ kind: 'disposed' })
        } catch {
          // One Agent cancellation failure cannot skip the other close barriers.
        }
      }
      await Promise.allSettled(closing)
    } finally {
      this.disposeClaimed()
      this.disposeDiscarded()
      this.disposeAgent()
      this.disposeSession()
    }
  }

  private async processSessionEvent(active: ActiveTurn, event: SessionEvent): Promise<void> {
    if (active.turnId === undefined) return
    if (event.type === 'turn/end' && event.data.turn === active.turnId) {
      active.turnEnded.resolve(event.data.reason)
      return
    }
    if (event.type === 'assistant/chunk') {
      if (event.data.turn !== active.turnId || event.data.chunk.type !== 'text-delta') return
      if (active.closing !== undefined || active.transportFailed) return
      try {
        await this.send(active, {
          event: 'assistant.delta',
          data: { text: event.data.chunk.text },
        })
      } catch (error: unknown) {
        this.handleTransportFailure(active, error)
      }
    }
  }

  private async closeActive(
    active: ActiveTurn,
    mode: 'signal' | 'transport' | 'dispose' | 'discarded' | 'agent-disposed',
  ): Promise<void> {
    if (active.closing !== undefined) return active.closing

    active.closing = Promise.resolve().then(async () => {
      if (active.turnId === undefined) {
        const removed = active.handle.agent.inbox.remove(active.message.id)
        if (removed || mode === 'discarded' || mode === 'agent-disposed') {
          await this.safeFlush(active)
        }
      } else if (mode === 'signal' || mode === 'transport') {
        await active.turnEnded.promise
        await this.safeFlush(active)
      } else if (mode === 'dispose') {
        await active.handle.agent.whenIdle()
        await this.safeFlush(active)
      } else if (mode === 'agent-disposed') {
        await this.safeFlush(active)
      }
      if (mode === 'discarded' || mode === 'agent-disposed') {
        await this.send(active, {
          event: 'turn.failed',
          data: { code: 'TURN_ABORTED', message: 'turn aborted', retryable: false },
        })
        await active.writer.end()
      }
    })
      .catch((_error: unknown) => {
        // A detached or disposed response cannot receive lifecycle completion.
      })
      .finally(() => {
        this.cleanup(active)
        active.closed.resolve()
      })
    return active.closing
  }

  private async safeFlush(active: ActiveTurn): Promise<boolean> {
    active.flushing ??= (async () => {
      try {
        return await this.ctx.sessions.flush(active.handle.agent.session)
      } catch {
        return false
      }
    })()
    return active.flushing
  }

  private send(active: ActiveTurn, event: TurnStreamEvent): Promise<void> {
    const delivery = active.sendTail.then(async () => {
      await active.writer.send(event)
    })
    active.sendTail = delivery.catch((_error: unknown) => {
      // The delivery caller handles this failure; the queue tail only remains usable.
    })
    return delivery
  }

  private async acceptAndReplay(active: ActiveTurn, turn: number): Promise<void> {
    try {
      await this.send(active, {
        event: 'turn.accepted',
        data: {
          requestId: active.request.requestId,
          sessionId: active.request.sessionId,
          turnId: turn,
        },
      })
    } catch (error: unknown) {
      this.handleTransportFailure(active, error)
    }

    while (active.bufferedEvents.length > 0) {
      const buffered = active.bufferedEvents.splice(0)
      for (const event of buffered) await this.processSessionEvent(active, event)
    }
  }

  private consumeBufferedTurnEnds(active: ActiveTurn): void {
    if (active.turnId === undefined) return
    for (const event of active.bufferedEvents.splice(0)) {
      if (event.type === 'turn/end' && event.data.turn === active.turnId) {
        active.turnEnded.resolve(event.data.reason)
      }
    }
  }

  private handleTransportFailure(active: ActiveTurn, _error: unknown): void {
    if (active.transportFailed) return
    active.transportFailed = true
    try {
      active.writer.abort()
    } catch {
      // A failed transport abort cannot replace the exact turn and flush barrier.
    }
    void this.closeActive(active, 'transport').catch((_closeError: unknown) => {
      // closeActive contains its work; this catch protects the detached callback boundary.
    })
  }

  private settleDetached(active: ActiveTurn, operation: Promise<unknown>): void {
    void operation.catch((error: unknown) => {
      this.handleTransportFailure(active, error)
    })
  }

  private cleanup(active: ActiveTurn): void {
    if (active.cleanedUp) return
    active.cleanedUp = true
    active.abortListener?.()
    active.releaseTurnInput?.()
    this.activeByAgent.delete(active.handle.agent)
    if (this.activeBySession.get(active.handle.agent.session) === active) {
      this.activeBySession.delete(active.handle.agent.session)
    }
    active.closed.resolve()
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T | PromiseLike<T>): void
  reject(reason?: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: Deferred<T>['resolve']
  let reject!: Deferred<T>['reject']
  const promise = new Promise<T>((fulfill, fail) => {
    resolve = fulfill
    reject = fail
  })
  return { promise, resolve, reject }
}

function failureEvent(reason: TurnEndReason): TurnStreamEvent {
  switch (reason.kind) {
    case 'completed':
      return { event: 'turn.completed', data: { reason: 'completed' } }
    case 'aborted':
      return { event: 'turn.failed', data: { code: 'TURN_ABORTED', message: 'turn aborted', retryable: false } }
    case 'blocked':
      return { event: 'turn.failed', data: { code: 'TURN_BLOCKED', message: 'turn blocked', retryable: false } }
    case 'error':
      return { event: 'turn.failed', data: { code: 'TURN_ERROR', message: 'turn failed', retryable: false } }
    case 'max-tokens':
      return {
        event: 'turn.failed',
        data: { code: 'TURN_MAX_TOKENS', message: 'turn reached the token limit', retryable: false },
      }
    case 'interrupted':
      return { event: 'turn.failed', data: { code: 'TURN_INTERRUPTED', message: 'turn interrupted', retryable: false } }
    default:
      return INTERNAL_FAILURE
  }
}

function failureEventForUnexpected(_error: unknown): TurnStreamEvent {
  return INTERNAL_FAILURE
}
