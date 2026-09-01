import { describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { TurnCoordinator } from '../src/turn-coordinator.js'

type Frame =
  | { event: 'turn.accepted'; data: { requestId: string; sessionId: string; turnId: number } }
  | { event: 'assistant.delta'; data: { text: string } }
  | { event: 'turn.completed'; data: { reason: 'completed' } }
  | { event: 'turn.failed'; data: { code: string; message: string; retryable: boolean } }

function createTurnHarness(): {
  coordinator: TurnCoordinator
  handle: AgentHandle
  request: { requestId: string; sessionId: string; message: string }
  writer: {
    send: ReturnType<typeof vi.fn<(frame: Frame) => Promise<void>>>
    drain: ReturnType<typeof vi.fn<() => Promise<void>>>
    end: ReturnType<typeof vi.fn<() => Promise<void>>>
  }
  signal: AbortSignal
  controller: AbortController
  emitClaimed: (message: ReturnType<typeof createUserMessage>, turn: number, agent?: Agent) => void
  emitSessionEvent: (session: Session, event: SessionEvent) => void
  followedMessage: () => ReturnType<typeof createUserMessage>
  events: () => Frame[]
  order: () => string[]
  flushResult: Deferred<boolean>
  idleResult: Deferred<void>
} {
  const order: string[] = []
  const frames: Frame[] = []
  const claimListeners = new Set<(payload: { agent: Agent; message: ReturnType<typeof createUserMessage>; turn: number }) => void>()
  const sessionListeners = new Set<(session: Session, event: SessionEvent) => void>()
  const controller = new AbortController()
  const flushResult = deferred<boolean>()
  const idleResult = deferred<void>()
  let followed: ReturnType<typeof createUserMessage> | undefined
  const session = { id: '01932f25-0000-7000-8000-000000000000' } as Session
  const handle = {
    agent: {
      session,
      followup: vi.fn((message: ReturnType<typeof createUserMessage>) => {
        order.push('followup')
        followed = message
      }),
      cancel: vi.fn(() => {
        order.push('cancel')
      }),
      whenIdle: vi.fn(async () => {
        order.push('idle')
        await idleResult.promise
      }),
    } as unknown as Agent,
    dispose: vi.fn(async () => {}),
  } as AgentHandle

  const writer = {
    send: vi.fn(async (frame: Frame) => {
      frames.push(frame)
      if (frame.event === 'turn.completed' || frame.event === 'turn.failed') order.push('terminal-written')
    }),
    drain: vi.fn(async () => {
      order.push('sse-drained')
    }),
    end: vi.fn(async () => {
      order.push('response-ended')
    }),
  }

  const coordinator = new TurnCoordinator({
    sessions: {
      flush: vi.fn(async () => {
        order.push('session-flushed')
        return flushResult.promise
      }),
    },
    on(event, listener) {
      if (event === 'agent/inbox/claimed') {
        order.push('subscribed-claimed')
        claimListeners.add(listener as (payload: { agent: Agent; message: ReturnType<typeof createUserMessage>; turn: number }) => void)
        return () => { claimListeners.delete(listener as (payload: { agent: Agent; message: ReturnType<typeof createUserMessage>; turn: number }) => void) }
      }
      order.push('subscribed-session')
      sessionListeners.add(listener as (session: Session, event: SessionEvent) => void)
      return () => { sessionListeners.delete(listener as (session: Session, event: SessionEvent) => void) }
    },
  })

  return {
    coordinator,
    handle,
    request: {
      requestId: 'req-01932',
      sessionId: session.id,
      message: 'hello',
    },
    writer,
    signal: controller.signal,
    controller,
    emitClaimed(message, turn, agent = handle.agent) {
      for (const listener of claimListeners) listener({ agent, message, turn })
    },
    emitSessionEvent(subject, event) {
      for (const listener of sessionListeners) listener(subject, event)
    },
    followedMessage() {
      if (followed === undefined) throw new Error('followup not yet called')
      return followed
    },
    events() {
      return [...frames]
    },
    order() {
      return [...order]
    },
    flushResult,
    idleResult,
  }
}

describe('TurnCoordinator', () => {
  it('subscribes before followup, correlates one claimed turn, and waits for durable completion', async () => {
    const {
      coordinator, handle, request, writer, signal,
      emitClaimed, emitSessionEvent, followedMessage, events, order, idleResult, flushResult,
    } = createTurnHarness()
    const running = coordinator.run(handle, request, writer, signal)

    expect(order().slice(0, 3)).toEqual(['subscribed-claimed', 'subscribed-session', 'followup'])

    emitSessionEvent(handle.agent.session, {
      type: 'assistant/chunk',
      data: { turn: 7, step: 1, chunk: { type: 'text-delta', index: 0, text: 'hello' } },
    } as SessionEvent)
    emitClaimed(createUserMessage({
      content: [{ type: 'text', text: 'wrong' }],
      source: { kind: 'user' },
    }), 7)
    emitClaimed(followedMessage(), 7, { ...handle.agent, session: handle.agent.session } as Agent)
    emitClaimed(followedMessage(), 7)
    emitSessionEvent(handle.agent.session, {
      type: 'assistant/chunk',
      data: { turn: 7, step: 1, chunk: { type: 'reasoning-delta', index: 0, text: 'ignore' } },
    } as SessionEvent)
    emitSessionEvent(handle.agent.session, {
      type: 'assistant/chunk',
      data: { turn: 8, step: 1, chunk: { type: 'text-delta', index: 0, text: 'skip' } },
    } as SessionEvent)
    emitSessionEvent(handle.agent.session, {
      type: 'assistant/chunk',
      data: { turn: 7, step: 1, chunk: { type: 'text-delta', index: 0, text: ' there' } },
    } as SessionEvent)
    emitSessionEvent(handle.agent.session, {
      type: 'turn/end',
      data: { turn: 7, reason: { kind: 'completed' } },
    } as SessionEvent)
    idleResult.resolve()
    flushResult.resolve(true)
    await running

    expect(events()).toEqual([
      { event: 'turn.accepted', data: { requestId: request.requestId, sessionId: request.sessionId, turnId: 7 } },
      { event: 'assistant.delta', data: { text: 'hello' } },
      { event: 'assistant.delta', data: { text: ' there' } },
      { event: 'turn.completed', data: { reason: 'completed' } },
    ])
    expect(order().slice(-5)).toEqual([
      'idle',
      'sse-drained',
      'session-flushed',
      'terminal-written',
      'response-ended',
    ])
  })

  it('fails closed when no session persistence listener participates', async () => {
    const {
      coordinator, handle, request, writer, signal,
      emitClaimed, emitSessionEvent, followedMessage, events, flushResult, idleResult,
    } = createTurnHarness()

    const running = coordinator.run(handle, request, writer, signal)
    emitClaimed(followedMessage(), 3)
    emitSessionEvent(handle.agent.session, {
      type: 'turn/end',
      data: { turn: 3, reason: { kind: 'completed' } },
    } as SessionEvent)
    idleResult.resolve()
    flushResult.resolve(false)
    await running

    expect(writer.send).toHaveBeenLastCalledWith({
      event: 'turn.failed',
      data: { code: 'PERSISTENCE_ERROR', message: 'session persistence is unavailable', retryable: false },
    })
    expect(events().some(frame => frame.event === 'turn.completed')).toBe(false)
  })

  it.each([
    [{ kind: 'aborted', reason: { kind: 'user' } }, 'TURN_ABORTED', 'turn aborted'],
    [{ kind: 'aborted', reason: { kind: 'disposed' } }, 'TURN_ABORTED', 'turn aborted'],
    [{ kind: 'blocked' }, 'TURN_BLOCKED', 'turn blocked'],
    [{ kind: 'error', error: { code: 'UNKNOWN', message: 'boom' } }, 'TURN_ERROR', 'turn failed'],
    [{ kind: 'max-tokens' }, 'TURN_MAX_TOKENS', 'turn reached the token limit'],
    [{ kind: 'interrupted' }, 'TURN_INTERRUPTED', 'turn interrupted'],
  ])('maps %j to a stable failure event', async (reason, code, message) => {
    const {
      coordinator, handle, request, writer, signal,
      emitClaimed, emitSessionEvent, followedMessage, flushResult, idleResult,
    } = createTurnHarness()

    const running = coordinator.run(handle, request, writer, signal)
    emitClaimed(followedMessage(), 5)
    emitSessionEvent(handle.agent.session, {
      type: 'turn/end',
      data: { turn: 5, reason },
    } as SessionEvent)
    idleResult.resolve()
    flushResult.resolve(true)
    await running

    expect(writer.send).toHaveBeenLastCalledWith({
      event: 'turn.failed',
      data: { code, message, retryable: false },
    })
  })

  it('cancels the active turn on response abort, waits for idle, flushes, and sends no terminal frame', async () => {
    const {
      coordinator, handle, request, writer, signal, controller,
      emitClaimed, followedMessage, events, idleResult, flushResult,
    } = createTurnHarness()
    const running = coordinator.run(handle, request, writer, signal)
    emitClaimed(followedMessage(), 9)

    controller.abort(new Error('response closed'))
    idleResult.resolve()
    flushResult.resolve(true)
    await running

    expect(handle.agent.cancel).toHaveBeenCalledWith({ kind: 'user' })
    expect(writer.end).not.toHaveBeenCalled()
    expect(events()).toEqual([
      { event: 'turn.accepted', data: { requestId: request.requestId, sessionId: request.sessionId, turnId: 9 } },
    ])
  })

  it('emits one persistence failure when flush rejects after a completed turn', async () => {
    const {
      coordinator, handle, request, writer, signal,
      emitClaimed, emitSessionEvent, followedMessage, events, idleResult, flushResult,
    } = createTurnHarness()
    const running = coordinator.run(handle, request, writer, signal)

    emitClaimed(followedMessage(), 4)
    emitSessionEvent(handle.agent.session, {
      type: 'turn/end',
      data: { turn: 4, reason: { kind: 'completed' } },
    } as SessionEvent)
    idleResult.resolve()
    flushResult.reject(new Error('flush failed'))
    await running

    expect(writer.send).toHaveBeenLastCalledWith({
      event: 'turn.failed',
      data: { code: 'PERSISTENCE_ERROR', message: 'session persistence is unavailable', retryable: false },
    })
    expect(events().filter(frame => frame.event === 'turn.failed' || frame.event === 'turn.completed')).toEqual([
      {
        event: 'turn.failed',
        data: { code: 'PERSISTENCE_ERROR', message: 'session persistence is unavailable', retryable: false },
      },
    ])
  })

  it('disposes active turns by cancelling them and waiting for their drains', async () => {
    const first = createTurnHarness()
    const second = createTurnHarness()
    const firstRun = first.coordinator.run(first.handle, first.request, first.writer, first.signal)
    const secondRun = first.coordinator.run(second.handle, {
      ...second.request,
      sessionId: '01932f25-0000-7000-8000-000000000001',
    }, second.writer, second.signal)

    first.emitClaimed(first.followedMessage(), 1)
    first.emitClaimed(second.followedMessage(), 2, second.handle.agent)
    const dispose = first.coordinator.dispose()
    first.idleResult.resolve()
    second.idleResult.resolve()
    first.flushResult.resolve(true)
    second.flushResult.resolve(true)

    await dispose
    await Promise.all([firstRun, secondRun])

    expect(first.handle.agent.cancel).toHaveBeenCalledWith({ kind: 'user' })
    expect(second.handle.agent.cancel).toHaveBeenCalledWith({ kind: 'user' })
    expect(first.writer.end).toHaveBeenCalledTimes(1)
    expect(second.writer.end).toHaveBeenCalledTimes(1)
  })
})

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
