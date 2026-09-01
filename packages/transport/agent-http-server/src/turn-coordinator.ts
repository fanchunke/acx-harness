import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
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
}

export interface TurnCoordinatorContext {
  readonly sessions: {
    flush(session: Session): Promise<boolean>
  }
  on(
    event: 'agent/inbox/claimed',
    listener: (payload: { agent: Agent; message: UserMessage; turn: number }) => void,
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
  readonly bufferedEvents: SessionEvent[]
  readonly closed: Deferred<void>
  readonly turnEnded: Deferred<TurnEndReason>
  turnId?: number
  closing: Promise<void> | undefined
  replaying: Promise<void> | undefined
  sendTail: Promise<void>
  cleanedUp: boolean
  abortListener: (() => void) | undefined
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
  private readonly disposeSession: () => void
  private closed = false

  constructor(private readonly ctx: TurnCoordinatorContext) {
    this.disposeClaimed = ctx.on('agent/inbox/claimed', (payload) => {
      const active = this.activeByAgent.get(payload.agent)
      if (active === undefined || active.message.id !== payload.message.id || active.turnId !== undefined) return
      active.turnId = payload.turn
      active.replaying = this.send(active, {
        event: 'turn.accepted',
        data: { requestId: active.request.requestId, sessionId: active.request.sessionId, turnId: payload.turn },
      }).then(async () => {
        const buffered = active.bufferedEvents.splice(0)
        for (const event of buffered) await this.processSessionEvent(active, event)
      }).finally(() => {
        active.replaying = undefined
      })
    })
    this.disposeSession = ctx.on('session/event', (session, event) => {
      const active = this.activeBySession.get(session)
      if (active === undefined) return
      if (active.turnId === undefined || active.replaying !== undefined) {
        active.bufferedEvents.push(event)
        return
      }
      void this.processSessionEvent(active, event)
    })
  }

  async run(handle: AgentHandle, request: TurnRequest, writer: SseWriter, signal: AbortSignal): Promise<void> {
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
      bufferedEvents: [],
      closed: deferred<void>(),
      turnEnded: deferred<TurnEndReason>(),
      closing: undefined,
      replaying: undefined,
      sendTail: Promise.resolve(),
      cleanedUp: false,
      abortListener: undefined,
    }
    const onAbort = () => { void this.closeActive(active, 'signal') }
    active.abortListener = () => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    this.activeByAgent.set(handle.agent, active)
    this.activeBySession.set(handle.agent.session, active)

    try {
      handle.agent.followup(message)
      const outcome = await Promise.race([
        active.turnEnded.promise.then(reason => ({ kind: 'turn-ended' as const, reason })),
        active.closed.promise.then(() => ({ kind: 'closed' as const })),
      ])
      if (outcome.kind === 'closed') return

      await handle.agent.whenIdle()
      if (active.closing !== undefined) {
        await active.closed.promise
        return
      }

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
    this.disposeClaimed()
    this.disposeSession()
    await Promise.allSettled([...this.activeByAgent.values()].map(active => this.closeActive(active, 'dispose')))
  }

  private async processSessionEvent(active: ActiveTurn, event: SessionEvent): Promise<void> {
    if (active.turnId === undefined) return
    if (event.type === 'assistant/chunk') {
      if (event.data.turn !== active.turnId || event.data.chunk.type !== 'text-delta') return
      await this.send(active, {
        event: 'assistant.delta',
        data: { text: event.data.chunk.text },
      })
      return
    }
    if (event.type === 'turn/end' && event.data.turn === active.turnId) {
      active.turnEnded.resolve(event.data.reason)
    }
  }

  private async closeActive(active: ActiveTurn, mode: 'signal' | 'dispose'): Promise<void> {
    if (active.closing !== undefined) return active.closing

    active.closing = (async () => {
      active.handle.agent.cancel({ kind: 'user' })
      await active.handle.agent.whenIdle()
      await this.safeFlush(active)
      if (mode === 'dispose') await active.writer.end()
    })()
      .finally(() => {
        this.cleanup(active)
        active.closed.resolve()
      })
    return active.closing
  }

  private async safeFlush(active: ActiveTurn): Promise<boolean> {
    try {
      return await this.ctx.sessions.flush(active.handle.agent.session)
    } catch {
      return false
    }
  }

  private send(active: ActiveTurn, event: TurnStreamEvent): Promise<void> {
    active.sendTail = active.sendTail.then(async () => {
      await active.writer.send(event)
    })
    return active.sendTail
  }

  private cleanup(active: ActiveTurn): void {
    if (active.cleanedUp) return
    active.cleanedUp = true
    active.abortListener?.()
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
