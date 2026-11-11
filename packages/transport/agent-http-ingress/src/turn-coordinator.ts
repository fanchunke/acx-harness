import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { parseTurnResult, type AcxAgentRuntime, type AcxAgentRuntimeTurnInput, type AcxTurnResult, type AcxTokenUsage } from '@acx/dsh-agent-runtime'
import type { Agent, AgentHandle, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent, TurnEndReason } from '@deepseek-ai/dsh-session'

export type TurnFailureCode =
  | 'TURN_ABORTED'
  | 'TURN_TIMEOUT'
  | 'FINAL_RESPONSE_MISSING'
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

/** Failure diagnostics only; no unvalidated answer, evidence text or credentials. */
export interface TurnFailureSnapshot {
  readonly requestId: string
  readonly sessionId: string
  readonly turnId: number | null
  readonly persistence: 'not_attempted' | 'pending' | 'confirmed' | 'failed'
  readonly hasValidatedResponse: boolean
  readonly usage: AcxTokenUsage | null
}

/** Observed tool scheduling/results, without arguments, output or raw provider IDs. */
export interface ToolProgress {
  readonly requestId: string
  readonly sessionId: string
  readonly turnId: number
  readonly step: number
  /** Turn-local public identity, distinct from the provider's tool call ID. */
  readonly toolCallId: string
  readonly toolName: 'knowledge_search' | 'finalize_response' | 'task_list' | 'task_activate' | 'task_exit'
  /** Called means scheduled; completed does not imply persistence, answer delivery, or SOP activation in this request. */
  readonly status: 'called' | 'completed' | 'failed'
}

export type TurnStreamEvent =
  | { event: 'turn.accepted'; data: { requestId: string; sessionId: string; turnId: number } }
  | { event: 'tool.progress'; data: ToolProgress }
  | { event: 'assistant.delta'; data: { text: string } }
  | { event: 'turn.completed'; data: { reason: 'completed'; result?: AcxTurnResult } }
  | { event: 'turn.failed'; data: { code: TurnFailureCode; message: string; retryable: boolean; snapshot?: TurnFailureSnapshot } }

export interface SseWriter {
  send(event: TurnStreamEvent): Promise<void>
  /** Optional SSE comment support for long-running turns. */
  heartbeat?(): Promise<void>
  drain(): Promise<void>
  end(): Promise<void>
  /** Force the transport closed so shutdown never depends on client drain. */
  abort(): void
}

export interface TurnCoordinatorContext {
  readonly acxAgentRuntime: Pick<AcxAgentRuntime, 'bindTurnInput'> & Partial<Pick<AcxAgentRuntime, 'hasBackend'>>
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
    event: 'agent/request-error',
    listener: (payload: { agent: Agent }, next: () => Promise<RequestErrorAction>) => Promise<RequestErrorAction>,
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
  readonly shutdownIdle: Deferred<void>
  readonly requiresFinalResponse: boolean
  candidate: string
  finalResponse: AcxTurnResult | undefined
  readonly finalCalls: Set<string>
  readonly progressCalls: Map<string, {
    readonly id: string
    readonly name: ToolProgress['toolName']
    readonly sourceSeq: number
    finished: boolean
  }>
  executionEnded: boolean
  readonly usageSteps: Set<number>
  readonly usage: { inputTokens: number; outputTokens: number; totalTokens: number }
  usageKnown: boolean
  timedOut: boolean
  deadline: ReturnType<typeof setTimeout> | undefined
  heartbeatTimer: ReturnType<typeof setTimeout> | undefined
  heartbeatPending: boolean
  terminalQueued: boolean
  turnId?: number
  closing: Promise<void> | undefined
  replaying: Promise<void> | undefined
  flushing: Promise<boolean> | undefined
  persistence: TurnFailureSnapshot['persistence']
  sendTail: Promise<void>
  cleanedUp: boolean
  closeFailed: boolean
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

// Progress is advisory: bound its memory and queued frames without limiting tool execution.
const MAX_TOOL_PROGRESS_CALLS = 64

export class TurnCoordinator {
  private readonly activeByAgent = new Map<Agent, ActiveTurn>()
  private readonly activeBySession = new Map<Session, ActiveTurn>()
  private readonly disposeClaimed: () => void
  private readonly disposeDiscarded: () => void
  private readonly disposeAgent: () => void
  private readonly disposeSession: () => void
  private readonly disposeRequestError: () => void
  private closed = false
  private disposal: Promise<void> | undefined

  constructor(
    private readonly ctx: TurnCoordinatorContext,
    private readonly options: { turnTimeoutMs?: number; writeTimeoutMs?: number; heartbeatIntervalMs?: number } = {},
  ) {
    const timeout = options.turnTimeoutMs ?? 120_000
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) {
      throw new TypeError('turnTimeoutMs must be a positive timer-safe integer')
    }
    const writeTimeout = options.writeTimeoutMs ?? 10_000
    if (!Number.isSafeInteger(writeTimeout) || writeTimeout < 1 || writeTimeout > 2_147_483_647) {
      throw new TypeError('writeTimeoutMs must be a positive timer-safe integer')
    }
    const heartbeatInterval = options.heartbeatIntervalMs ?? 15_000
    if (!Number.isSafeInteger(heartbeatInterval) || heartbeatInterval < 0 || heartbeatInterval > 2_147_483_647) {
      throw new TypeError('heartbeatIntervalMs must be zero or a positive timer-safe integer')
    }
    this.disposeRequestError = ctx.on('agent/request-error', ({ agent }, next) => {
      const active = this.activeByAgent.get(agent)
      if (active !== undefined) active.usageKnown = false
      return next()
    })
    this.disposeClaimed = ctx.on('agent/inbox/claimed', (payload) => {
      const active = this.activeByAgent.get(payload.agent)
      if (active === undefined || active.message.id !== payload.message.id || active.turnId !== undefined) return
      active.turnId = payload.turn
      try {
        active.releaseTurnInput = this.ctx.acxAgentRuntime.bindTurnInput(
          payload.agent,
          payload.turn,
          active.turnInput,
        )
      } catch {
        // Veto the exact claimed turn; do not let it run without its trusted context.
        payload.agent.cancel({ kind: 'hook', reason: 'ACX turn input binding failed' })
        throw new Error('ACX turn input binding failed')
      }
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
      if (event.type === 'turn/end' && event.data.turn === active.turnId) {
        if (active.deadline !== undefined) clearTimeout(active.deadline)
      }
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
      requiresFinalResponse: this.ctx.acxAgentRuntime.hasBackend ?? false,
      candidate: '',
      finalResponse: undefined,
      finalCalls: new Set(),
      progressCalls: new Map(),
      executionEnded: false,
      usageSteps: new Set(),
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      usageKnown: true,
      timedOut: false,
      deadline: undefined,
      heartbeatTimer: undefined,
      heartbeatPending: false,
      terminalQueued: false,
      handle,
      request,
      writer,
      signal,
      message,
      turnInput,
      bufferedEvents: [],
      closed: deferred<void>(),
      turnEnded: deferred<TurnEndReason>(),
      shutdownIdle: deferred<void>(),
      closing: undefined,
      replaying: undefined,
      flushing: undefined,
      persistence: 'not_attempted',
      sendTail: Promise.resolve(),
      cleanedUp: false,
      closeFailed: false,
      transportFailed: false,
      abortListener: undefined,
      releaseTurnInput: undefined,
    }
    // Some turns already reached their exact end when shutdown's idle wait fails.
    void active.shutdownIdle.promise.catch(() => {})
    const onAbort = () => { this.settleDetached(active, this.closeActive(active, 'signal')) }
    active.abortListener = () => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    this.activeByAgent.set(handle.agent, active)
    this.activeBySession.set(handle.agent.session, active)

    active.deadline = setTimeout(() => {
      active.timedOut = true
      try {
        if (active.turnId === undefined) {
          if (handle.agent.inbox.remove(active.message.id)) {
            active.turnEnded.resolve({ kind: 'aborted', reason: { kind: 'hook', reason: 'ACX turn deadline exceeded' } })
          }
        } else {
          handle.agent.cancel({ kind: 'hook', reason: 'ACX turn deadline exceeded' })
        }
      } catch {
        this.handleTransportFailure(active, new Error('turn cancellation failed'))
      }
    }, this.options.turnTimeoutMs ?? 120_000)
    active.deadline.unref()
    try {
      if (signal.aborted) {
        await this.closeActive(active, 'signal')
        return
      }
      handle.agent.followup(message)
      this.scheduleHeartbeat(active)
      const outcome = await Promise.race([
        active.turnEnded.promise.then(reason => ({ kind: 'turn-ended' as const, reason })),
        active.closed.promise.then(() => ({ kind: 'closed' as const })),
      ])
      if (outcome.kind === 'closed') return

      await active.replaying
      await active.sendTail
      try {
        await this.writeOperation(active, () => writer.drain())
      } catch (error: unknown) {
        // A drain failure is a transport failure even if prior sends succeeded.
        this.handleTransportFailure(active, error)
        await active.closed.promise
        return
      }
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
      else if (active.timedOut) {
        await this.send(active, { event: 'turn.failed', data: { code: 'TURN_TIMEOUT', message: 'turn deadline exceeded', retryable: false } })
      } else if (outcome.reason.kind === 'completed') {
        const result = this.resultFor(active)
        if (result === undefined) {
          await this.send(active, { event: 'turn.failed', data: { code: 'FINAL_RESPONSE_MISSING', message: 'turn produced no validated final response', retryable: false } })
        } else {
          // Publish only accepted text, after the exact turn has reached its durability barrier.
          await this.send(active, { event: 'assistant.delta', data: { text: result.answer } })
          await this.send(active, { event: 'turn.completed', data: { reason: 'completed', result } })
        }
      } else {
        await this.send(active, failureEvent(outcome.reason))
      }
      await this.writeOperation(active, () => writer.end())
    } catch (error: unknown) {
      if (active.terminalQueued) this.handleTransportFailure(active, error)
      if (active.closing !== undefined) {
        await active.closed.promise
        return
      }
      try {
        await this.send(active, failureEventForUnexpected(error))
        await this.writeOperation(active, () => writer.end())
      } catch (deliveryError: unknown) {
        this.handleTransportFailure(active, deliveryError)
        await active.closed.promise
      }
    } finally {
      this.cleanup(active)
    }
  }

  dispose(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal
    const disposal = deferred<void>()
    this.disposal = disposal.promise
    this.closed = true
    const activeTurns = [...this.activeByAgent.values()]
    for (const active of activeTurns) {
      this.stopHeartbeat(active)
      active.transportFailed = true
      try {
        active.writer.abort()
      } catch {
        // A writer abort failure cannot skip Agent and persistence teardown.
      }
    }
    const closing = activeTurns.map(active => this.closeActive(active, 'dispose'))
    const completion = (async () => {
      try {
        for (const active of activeTurns) {
          if (active.turnId === undefined) continue
          try {
            active.handle.agent.cancel({ kind: 'disposed' })
          } catch {
            // One Agent cancellation failure cannot skip the other close barriers.
          }
          void Promise.resolve().then(() => active.handle.agent.whenIdle()).then(
            () => active.shutdownIdle.resolve(),
            () => {
              active.closeFailed = true
              active.shutdownIdle.reject(new Error('Agent idle barrier failed during shutdown'))
            },
          )
        }
        await Promise.allSettled(closing)
        if (activeTurns.some(active => active.closeFailed)) {
          throw new Error('turn coordinator shutdown did not complete safely')
        }
      } finally {
        this.disposeClaimed()
        this.disposeDiscarded()
        this.disposeAgent()
        this.disposeSession()
        this.disposeRequestError()
      }
    })()
    void completion.then(disposal.resolve, disposal.reject)
    return this.disposal
  }

  private async processSessionEvent(active: ActiveTurn, event: SessionEvent): Promise<void> {
    if (active.turnId === undefined) return
    if (event.type === 'turn/end' && event.data.turn === active.turnId) {
      active.executionEnded = true
      active.turnEnded.resolve(event.data.reason)
      return
    }
    if (event.type === 'assistant/message' && event.data.turn === active.turnId) {
      if (!active.usageSteps.has(event.data.step)) {
        active.usageSteps.add(event.data.step)
        const usage = event.data.usage
        if (usage === undefined) active.usageKnown = false
        else {
          const input = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
          const output = usage.outputTokens
          if (![input, output].every(value => Number.isSafeInteger(value) && value >= 0)) active.usageKnown = false
          else {
            active.usage.inputTokens += input
            active.usage.outputTokens += output
            active.usage.totalTokens += input + output
          }
        }
      }
      if (!event.data.interrupted) {
        active.candidate = event.data.message.content
          .filter(block => block.type === 'text')
          .map(block => block.text).join('')
      }
      return
    }
    if (event.type === 'tool/call' && event.data.turn === active.turnId) {
      if (event.data.name === 'finalize_response') active.finalCalls.add(String(event.data.callId))
      this.publishToolProgress(active, event)
      return
    }
    if (event.type === 'tool/result' && event.data.turn === active.turnId) {
      if (active.finalCalls.has(String(event.data.message.content[0].toolCallId)) && !event.data.message.content[0].isError) {
        const meta = event.data.meta
        if (meta !== null && typeof meta === 'object' && !Array.isArray(meta)) {
          active.finalResponse = parseTurnResult(meta.acxFinalResponse)
        }
      }
      this.publishToolProgress(active, event)
    }
    // Raw chunks include abandoned attempts and are deliberately not public output.
  }

  private publishToolProgress(active: ActiveTurn, event: Extract<SessionEvent, { type: 'tool/call' | 'tool/result' }>): void {
    if (active.turnId === undefined || active.executionEnded || active.cleanedUp || this.closed
      || active.closing !== undefined || active.signal.aborted || active.transportFailed || active.terminalQueued
      || (event.type === 'tool/result' && event.surfaceOp !== 'append')
      || !Number.isSafeInteger(event.data.step) || event.data.step < 0) return

    const callId = event.type === 'tool/call' ? event.data.callId : event.data.message.content[0].toolCallId
    const key = JSON.stringify([event.data.step, callId])
    let call = active.progressCalls.get(key)
    let status: ToolProgress['status']
    if (event.type === 'tool/call') {
      if (event.data.name !== 'knowledge_search' && event.data.name !== 'finalize_response'
        && event.data.name !== 'task_list' && event.data.name !== 'task_activate' && event.data.name !== 'task_exit') return
      if (call !== undefined || active.progressCalls.size >= MAX_TOOL_PROGRESS_CALLS
        || !Number.isSafeInteger(event.seq) || event.seq < 0) return
      call = { id: `T${active.progressCalls.size + 1}`, name: event.data.name, sourceSeq: event.seq, finished: false }
      active.progressCalls.set(key, call)
      status = 'called'
    } else {
      if (call === undefined || call.finished || event.sourceEventSeqs?.length !== 1
        || event.sourceEventSeqs[0] !== call.sourceSeq) return
      call.finished = true
      status = event.data.message.content[0].isError ? 'failed' : 'completed'
    }
    this.settleDetached(active, this.send(active, {
      event: 'tool.progress',
      data: {
        requestId: active.request.requestId,
        sessionId: active.request.sessionId,
        turnId: active.turnId,
        step: event.data.step,
        toolCallId: call.id,
        toolName: call.name,
        status,
      },
    }))
  }

  private resultFor(active: ActiveTurn): AcxTurnResult | undefined {
    const usage = this.usageFor(active)
    if (active.finalResponse !== undefined) return Object.freeze({ ...active.finalResponse, usage })
    if (active.requiresFinalResponse || active.candidate.trim().length === 0) return undefined
    return Object.freeze({
      kind: 'social', answer: active.candidate, citations: Object.freeze([]),
      evidenceStatus: 'not_searched', usage,
    })
  }

  private usageFor(active: ActiveTurn): AcxTokenUsage | null {
    const counts = active.usage
    return active.usageKnown && active.usageSteps.size > 0
      && Object.values(counts).every(Number.isSafeInteger) ? Object.freeze({ ...counts }) : null
  }

  private async closeActive(
    active: ActiveTurn,
    mode: 'signal' | 'transport' | 'dispose' | 'discarded' | 'agent-disposed',
  ): Promise<void> {
    this.stopHeartbeat(active)
    if (active.closing !== undefined) return active.closing

    active.closing = Promise.resolve().then(async () => {
      if (active.turnId === undefined) {
        const removed = active.handle.agent.inbox.remove(active.message.id)
        if (removed || mode === 'discarded' || mode === 'agent-disposed') {
          await this.safeFlush(active)
        }
      } else if (mode === 'signal' || mode === 'transport') {
        // Plugin disposal can unregister session listeners before turn/end.
        // Only a real idle barrier may substitute for that notification.
        await Promise.race([active.turnEnded.promise, active.shutdownIdle.promise])
        await this.safeFlush(active)
      } else if (mode === 'dispose') {
        await active.shutdownIdle.promise
        await this.safeFlush(active)
      } else if (mode === 'agent-disposed') {
        await this.safeFlush(active)
      }
      if (mode === 'discarded' || mode === 'agent-disposed') {
        await this.send(active, {
          event: 'turn.failed',
          data: { code: 'TURN_ABORTED', message: 'turn aborted', retryable: false },
        })
        await this.writeOperation(active, () => active.writer.end())
      }
    })
      .catch((_error: unknown) => {
        active.closeFailed = true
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
      active.persistence = 'pending'
      try {
        const participated = await this.ctx.sessions.flush(active.handle.agent.session)
        active.persistence = participated ? 'confirmed' : 'failed'
        if (!participated) active.closeFailed = true
        return participated
      } catch {
        active.persistence = 'failed'
        active.closeFailed = true
        return false
      }
    })()
    return active.flushing
  }

  private send(active: ActiveTurn, event: TurnStreamEvent): Promise<void> {
    if (active.terminalQueued) return Promise.reject(new Error('SSE terminal event has already been queued'))
    if (event.event === 'turn.completed' || event.event === 'turn.failed') {
      active.terminalQueued = true
      this.stopHeartbeat(active)
    }
    const delivery = active.sendTail.then(async () => {
      if (event.event === 'tool.progress' && (this.closed || active.cleanedUp || active.transportFailed
        || active.closing !== undefined || active.signal.aborted)) return
      if (active.cleanedUp || active.transportFailed
        || this.activeByAgent.get(active.handle.agent) !== active
        || this.activeBySession.get(active.handle.agent.session) !== active) {
        throw new Error('SSE turn is no longer active')
      }
      const frame: TurnStreamEvent = event.event === 'turn.failed'
        ? {
            event: 'turn.failed',
            data: {
              ...event.data,
              snapshot: Object.freeze({
                requestId: active.request.requestId,
                sessionId: active.request.sessionId,
                turnId: active.turnId ?? null,
                persistence: active.persistence,
                hasValidatedResponse: active.finalResponse !== undefined,
                usage: this.usageFor(active),
              }),
            },
          }
        : event
      await this.writeOperation(active, () => active.writer.send(frame))
    })
    active.sendTail = delivery.catch((error: unknown) => {
      // Delivery failure closes this transport while retaining exact-turn and flush barriers.
      this.handleTransportFailure(active, error)
    })
    return delivery
  }

  private scheduleHeartbeat(active: ActiveTurn): void {
    const interval = this.options.heartbeatIntervalMs ?? 15_000
    const heartbeat = active.writer.heartbeat
    if (interval === 0 || heartbeat === undefined || active.heartbeatPending
      || active.heartbeatTimer !== undefined || this.closed || active.cleanedUp
      || active.closing !== undefined || active.signal.aborted || active.transportFailed || active.terminalQueued) return

    active.heartbeatTimer = setTimeout(() => {
      active.heartbeatTimer = undefined
      active.heartbeatPending = true
      const delivery = active.sendTail.then(async () => {
        if (this.closed || active.cleanedUp || active.closing !== undefined
          || active.signal.aborted || active.transportFailed || active.terminalQueued) return
        await this.writeOperation(active, () => heartbeat.call(active.writer))
      })
      active.sendTail = delivery.catch((error: unknown) => {
        this.handleTransportFailure(active, error)
      }).finally(() => {
        active.heartbeatPending = false
        this.scheduleHeartbeat(active)
      })
    }, interval)
    active.heartbeatTimer.unref()
  }

  private stopHeartbeat(active: ActiveTurn): void {
    if (active.heartbeatTimer !== undefined) clearTimeout(active.heartbeatTimer)
    active.heartbeatTimer = undefined
  }

  private async writeOperation(active: ActiveTurn, operation: () => Promise<void>): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.resolve().then(operation),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => {
            try { active.writer.abort() } catch { /* Preserve the timeout failure. */ }
            reject(new Error('SSE delivery deadline exceeded'))
          }, this.options.writeTimeoutMs ?? 10_000)
          timeout.unref()
        }),
      ])
    } finally {
      if (timeout !== undefined) clearTimeout(timeout)
    }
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
    this.stopHeartbeat(active)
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
    this.stopHeartbeat(active)
    if (active.deadline !== undefined) clearTimeout(active.deadline)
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
