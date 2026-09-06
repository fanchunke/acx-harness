import { describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { AcxAgentRuntimeTurnInput } from '@acx/dsh-agent-runtime'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { TurnCoordinator } from '../src/turn-coordinator.js'

type UserMessage = ReturnType<typeof createUserMessage>

type Frame =
  | { event: 'turn.accepted'; data: { requestId: string; sessionId: string; turnId: number } }
  | { event: 'assistant.delta'; data: { text: string } }
  | { event: 'turn.completed'; data: { reason: 'completed' } }
  | { event: 'turn.failed'; data: { code: string; message: string; retryable: boolean } }

function createTurnHarness() {
  const order: string[] = []
  const frames: Frame[] = []
  const claimListeners = new Set<(payload: { agent: Agent; message: UserMessage; turn: number }) => void>()
  const discardedListeners = new Set<(payload: { agent: Agent; message: UserMessage }) => void>()
  const agentListeners = new Set<(payload: { agent: Agent }) => void>()
  const sessionListeners = new Set<(session: Session, event: SessionEvent) => void>()
  const controller = new AbortController()
  const flushResult = deferred<boolean>()
  const idleResult = deferred<void>()
  const releaseTurnInput = vi.fn(() => {
    order.push('turn-input-released')
  })
  const bindTurnInput = vi.fn((agent: Agent, turn: number, _input: AcxAgentRuntimeTurnInput) => {
    order.push(`turn-input-bound:${agent.session.id}:${turn}`)
    return releaseTurnInput
  })
  let messagePending = false
  const removePending = vi.fn((_messageId: string) => {
    order.push('pending-removed')
    if (!messagePending) return false
    messagePending = false
    return true
  })
  let followed: UserMessage | undefined
  const session = { id: '01932f25-0000-7000-8000-000000000000' } as Session
  const handle = {
    agent: {
      session,
      inbox: { remove: removePending },
      followup: vi.fn((message: UserMessage) => {
        order.push('followup')
        followed = message
        messagePending = true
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
  const turnInput: AcxAgentRuntimeTurnInput = {
    access: { authorization: 'Bearer delegated-turn-token' },
    userMetadata: { locale: 'zh-CN', visitorTier: 'gold' },
  }
  const writer = {
    send: vi.fn(async (frame: Frame) => {
      frames.push(frame)
      if (frame.event === 'turn.completed' || frame.event === 'turn.failed') order.push('terminal-written')
    }),
    drain: vi.fn(async () => {
      order.push('sse-drained')
    }),
    abort: vi.fn(() => {
      order.push('response-aborted')
    }),
    end: vi.fn(async () => {
      order.push('response-ended')
    }),
  }
  const coordinator = new TurnCoordinator({
    acxAgentRuntime: { bindTurnInput },
    sessions: {
      flush: vi.fn(async () => {
        order.push('session-flushed')
        return flushResult.promise
      }),
    },
    on(event, listener) {
      if (event === 'agent/inbox/claimed') {
        order.push('subscribed-claimed')
        const claimed = listener as (payload: { agent: Agent; message: UserMessage; turn: number }) => void
        claimListeners.add(claimed)
        return () => { claimListeners.delete(claimed) }
      }
      if (event === 'agent/inbox/discarded') {
        order.push('subscribed-discarded')
        const discarded = listener as (payload: { agent: Agent; message: UserMessage }) => void
        discardedListeners.add(discarded)
        return () => { discardedListeners.delete(discarded) }
      }
      if (event === 'agent/disposed') {
        order.push('subscribed-agent')
        const disposed = listener as (payload: { agent: Agent }) => void
        agentListeners.add(disposed)
        return () => { agentListeners.delete(disposed) }
      }
      order.push('subscribed-session')
      const sessionEvent = listener as (session: Session, event: SessionEvent) => void
      sessionListeners.add(sessionEvent)
      return () => { sessionListeners.delete(sessionEvent) }
    },
  })

  return {
    coordinator,
    handle,
    request: { requestId: 'req-01932', sessionId: session.id, message: 'hello' },
    turnInput,
    writer,
    signal: controller.signal,
    controller,
    bindTurnInput,
    releaseTurnInput,
    removePending,
    emitClaimed(message: UserMessage, turn: number, agent = handle.agent) {
      if (agent === handle.agent && message === followed) messagePending = false
      for (const listener of claimListeners) listener({ agent, message, turn })
    },
    emitDiscarded(message: UserMessage, agent = handle.agent) {
      if (agent === handle.agent && message === followed) messagePending = false
      for (const listener of discardedListeners) listener({ agent, message })
    },
    emitAgentDisposed(agent = handle.agent) {
      for (const listener of agentListeners) listener({ agent })
    },
    emitSessionEvent(subject: Session, event: SessionEvent) {
      for (const listener of sessionListeners) listener(subject, event)
    },
    followedMessage(): UserMessage {
      if (followed === undefined) throw new Error('followup not yet called')
      return followed
    },
    events: () => [...frames],
    order: () => [...order],
    flushResult,
    idleResult,
  }
}

describe('TurnCoordinator', () => {
  it('binds ingress input only after the exact message is claimed and releases it after completion', async () => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)

    expect(h.order().slice(0, 5)).toEqual([
      'subscribed-claimed',
      'subscribed-discarded',
      'subscribed-agent',
      'subscribed-session',
      'followup',
    ])
    expect(h.bindTurnInput).not.toHaveBeenCalled()
    h.emitClaimed(createUserMessage({
      content: [{ type: 'text', text: 'wrong' }],
      source: { kind: 'user' },
    }), 7)
    h.emitClaimed(h.followedMessage(), 7, { ...h.handle.agent, session: h.handle.agent.session } as Agent)
    expect(h.bindTurnInput).not.toHaveBeenCalled()

    h.emitClaimed(h.followedMessage(), 7)
    expect(h.bindTurnInput).toHaveBeenCalledOnce()
    expect(h.bindTurnInput).toHaveBeenCalledWith(h.handle.agent, 7, h.turnInput)
    expect(h.releaseTurnInput).not.toHaveBeenCalled()

    h.emitSessionEvent(h.handle.agent.session, chunk(7, 'reasoning-delta', 'ignore'))
    h.emitSessionEvent(h.handle.agent.session, chunk(8, 'text-delta', 'skip'))
    h.emitSessionEvent(h.handle.agent.session, chunk(7, 'text-delta', 'hello'))
    h.emitSessionEvent(h.handle.agent.session, chunk(7, 'text-delta', ' there'))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(7, { kind: 'completed' }))
    h.flushResult.resolve(true)
    await running

    expect(h.events()).toEqual([
      { event: 'turn.accepted', data: { requestId: h.request.requestId, sessionId: h.request.sessionId, turnId: 7 } },
      { event: 'assistant.delta', data: { text: 'hello' } },
      { event: 'assistant.delta', data: { text: ' there' } },
      { event: 'turn.completed', data: { reason: 'completed' } },
    ])
    expect(h.handle.agent.whenIdle).not.toHaveBeenCalled()
    expect(h.releaseTurnInput).toHaveBeenCalledOnce()
    expect(h.order().slice(-5)).toEqual([
      'sse-drained',
      'session-flushed',
      'terminal-written',
      'response-ended',
      'turn-input-released',
    ])
  })

  it('does not enqueue a followup when the response was already aborted', async () => {
    const h = createTurnHarness()
    h.controller.abort(new Error('response already closed'))

    await h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)

    expect(h.handle.agent.followup).not.toHaveBeenCalled()
    expect(h.removePending).toHaveBeenCalledOnce()
    expect(h.bindTurnInput).not.toHaveBeenCalled()
    expect(h.handle.agent.cancel).not.toHaveBeenCalled()
    expect(h.handle.agent.whenIdle).not.toHaveBeenCalled()
  })

  it('removes only its own pending message when the response disconnects before claim', async () => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    const message = h.followedMessage()

    h.flushResult.resolve(true)
    h.controller.abort(new Error('response closed'))
    await running

    expect(h.removePending).toHaveBeenCalledOnce()
    expect(h.removePending).toHaveBeenCalledWith(message.id)
    expect(h.bindTurnInput).not.toHaveBeenCalled()
    expect(h.handle.agent.cancel).not.toHaveBeenCalled()
    expect(h.handle.agent.whenIdle).not.toHaveBeenCalled()
    expect(h.writer.end).not.toHaveBeenCalled()
    expect(h.order().indexOf('pending-removed')).toBeLessThan(h.order().indexOf('session-flushed'))
  })

  it('waits for the exact claimed turn to end after disconnect without cancelling or waiting for idle', async () => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 9)
    h.controller.abort(new Error('response closed'))
    h.flushResult.resolve(true)

    h.emitSessionEvent(h.handle.agent.session, turnEnd(8, { kind: 'completed' }))
    await expectPending(running)
    expect(h.handle.agent.cancel).not.toHaveBeenCalled()
    expect(h.handle.agent.whenIdle).not.toHaveBeenCalled()

    h.emitSessionEvent(h.handle.agent.session, chunk(9, 'text-delta', 'after disconnect'))

    h.emitSessionEvent(h.handle.agent.session, turnEnd(9, { kind: 'completed' }))
    await running

    expect(h.handle.agent.cancel).not.toHaveBeenCalled()
    expect(h.handle.agent.whenIdle).not.toHaveBeenCalled()
    expect(h.events()).toEqual([
      { event: 'turn.accepted', data: { requestId: h.request.requestId, sessionId: h.request.sessionId, turnId: 9 } },
    ])
    expect(h.writer.end).not.toHaveBeenCalled()
  })

  it('ignores session events emitted before the message is claimed', async () => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)

    h.emitSessionEvent(h.handle.agent.session, chunk(6, 'text-delta', 'too early'))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(6, { kind: 'completed' }))
    h.emitClaimed(h.followedMessage(), 6)
    h.flushResult.resolve(true)

    await expectPending(running)
    expect(h.events()).toEqual([
      { event: 'turn.accepted', data: { requestId: h.request.requestId, sessionId: h.request.sessionId, turnId: 6 } },
    ])

    h.emitSessionEvent(h.handle.agent.session, turnEnd(6, { kind: 'completed' }))
    await running
    expect(h.events()).not.toContainEqual({ event: 'assistant.delta', data: { text: 'too early' } })
  })

  it('finishes a discarded pending request instead of leaving it suspended', async () => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    const message = h.followedMessage()

    h.emitDiscarded(message)
    h.flushResult.resolve(true)
    await running

    expect(h.removePending).toHaveBeenCalledWith(message.id)
    expect(h.handle.agent.cancel).not.toHaveBeenCalled()
    expect(h.handle.agent.whenIdle).not.toHaveBeenCalled()
    expect(h.events()).toEqual([
      { event: 'turn.failed', data: { code: 'TURN_ABORTED', message: 'turn aborted', retryable: false } },
    ])
    expect(h.writer.end).toHaveBeenCalledOnce()
    expect(h.order().indexOf('pending-removed')).toBeLessThan(h.order().indexOf('session-flushed'))
    expect(h.order().indexOf('session-flushed')).toBeLessThan(h.order().indexOf('terminal-written'))
  })

  it('finishes a claimed request when its agent is disposed', async () => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 11)

    h.emitAgentDisposed()
    h.flushResult.resolve(true)
    await running

    expect(h.handle.agent.cancel).not.toHaveBeenCalled()
    expect(h.handle.agent.whenIdle).not.toHaveBeenCalled()
    expect(h.events()).toEqual([
      { event: 'turn.accepted', data: { requestId: h.request.requestId, sessionId: h.request.sessionId, turnId: 11 } },
      { event: 'turn.failed', data: { code: 'TURN_ABORTED', message: 'turn aborted', retryable: false } },
    ])
    expect(h.writer.end).toHaveBeenCalledOnce()
    expect(h.releaseTurnInput).toHaveBeenCalledOnce()
  })

  it('contains an accepted-frame failure and still consumes the buffered turn end', async () => {
    const h = createTurnHarness()
    h.writer.send.mockRejectedValueOnce(new Error('closed writer'))
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)

    h.emitClaimed(h.followedMessage(), 13)
    h.emitSessionEvent(h.handle.agent.session, chunk(13, 'text-delta', 'must not escape'))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(13, { kind: 'completed' }))
    h.flushResult.resolve(true)

    await running

    expect(h.events()).toEqual([])
    expect(h.handle.agent.cancel).not.toHaveBeenCalled()
    expect(h.handle.agent.whenIdle).not.toHaveBeenCalled()
    expect(h.writer.abort).toHaveBeenCalledOnce()
    expect(h.writer.end).not.toHaveBeenCalled()
    expect(h.releaseTurnInput).toHaveBeenCalledOnce()
  })

  it.each([3, 4])('does not lose turn end at replay handoff after %i microtasks', async (delay) => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 15)
    const eventDelivery = passMicrotasks(delay).then(() => {
      h.emitSessionEvent(h.handle.agent.session, turnEnd(15, { kind: 'completed' }))
    })
    h.flushResult.resolve(true)

    const winner = await Promise.race([
      running.then(() => 'completed' as const),
      passMicrotasks(50).then(() => 'barrier' as const),
    ])
    await eventDelivery
    if (winner === 'barrier') {
      h.emitSessionEvent(h.handle.agent.session, turnEnd(15, { kind: 'completed' }))
      await running
    }

    expect(winner).toBe('completed')
  })

  it('fails closed when no session persistence listener participates', async () => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 3)
    h.emitSessionEvent(h.handle.agent.session, turnEnd(3, { kind: 'completed' }))
    h.flushResult.resolve(false)
    await running

    expect(h.writer.send).toHaveBeenLastCalledWith({
      event: 'turn.failed',
      data: { code: 'PERSISTENCE_ERROR', message: 'session persistence is unavailable', retryable: false },
    })
    expect(h.events().some(frame => frame.event === 'turn.completed')).toBe(false)
    expect(h.handle.agent.whenIdle).not.toHaveBeenCalled()
  })

  it.each([
    [{ kind: 'aborted', reason: { kind: 'user' } }, 'TURN_ABORTED', 'turn aborted'],
    [{ kind: 'aborted', reason: { kind: 'disposed' } }, 'TURN_ABORTED', 'turn aborted'],
    [{ kind: 'blocked' }, 'TURN_BLOCKED', 'turn blocked'],
    [{ kind: 'error', error: { code: 'UNKNOWN', message: 'boom' } }, 'TURN_ERROR', 'turn failed'],
    [{ kind: 'max-tokens' }, 'TURN_MAX_TOKENS', 'turn reached the token limit'],
    [{ kind: 'interrupted' }, 'TURN_INTERRUPTED', 'turn interrupted'],
  ])('maps %j to a stable failure event', async (reason, code, message) => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 5)
    h.emitSessionEvent(h.handle.agent.session, turnEnd(5, reason))
    h.flushResult.resolve(true)
    await running

    expect(h.writer.send).toHaveBeenLastCalledWith({
      event: 'turn.failed',
      data: { code, message, retryable: false },
    })
    expect(h.handle.agent.whenIdle).not.toHaveBeenCalled()
  })

  it('emits one persistence failure when flush rejects after a completed turn', async () => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 4)
    h.emitSessionEvent(h.handle.agent.session, turnEnd(4, { kind: 'completed' }))
    h.flushResult.reject(new Error('flush failed'))
    await running

    expect(h.writer.send).toHaveBeenLastCalledWith({
      event: 'turn.failed',
      data: { code: 'PERSISTENCE_ERROR', message: 'session persistence is unavailable', retryable: false },
    })
    expect(h.events().filter(frame => frame.event === 'turn.failed' || frame.event === 'turn.completed')).toEqual([
      {
        event: 'turn.failed',
        data: { code: 'PERSISTENCE_ERROR', message: 'session persistence is unavailable', retryable: false },
      },
    ])
  })

  it('disposes active turns by cancelling them and waiting for their drains', async () => {
    const first = createTurnHarness()
    const second = createTurnHarness()
    const firstRun = first.coordinator.run(
      first.handle, first.request, first.writer, first.signal, first.turnInput,
    )
    const secondRun = first.coordinator.run(second.handle, {
      ...second.request,
      sessionId: '01932f25-0000-7000-8000-000000000001',
    }, second.writer, second.signal, second.turnInput)

    first.emitClaimed(first.followedMessage(), 1)
    first.emitClaimed(second.followedMessage(), 2, second.handle.agent)
    const dispose = first.coordinator.dispose()
    first.idleResult.resolve()
    second.idleResult.resolve()
    first.flushResult.resolve(true)

    await dispose
    await Promise.all([firstRun, secondRun])

    expect(first.handle.agent.cancel).toHaveBeenCalledWith({ kind: 'disposed' })
    expect(second.handle.agent.cancel).toHaveBeenCalledWith({ kind: 'disposed' })
    expect(first.handle.agent.whenIdle).toHaveBeenCalledOnce()
    expect(second.handle.agent.whenIdle).toHaveBeenCalledOnce()
    expect(first.writer.abort).toHaveBeenCalledTimes(1)
    expect(second.writer.abort).toHaveBeenCalledTimes(1)
    expect(first.writer.end).not.toHaveBeenCalled()
    expect(second.writer.end).not.toHaveBeenCalled()
  })

  it('forces a backpressured accepted frame closed before awaiting Agent disposal', async () => {
    const h = createTurnHarness()
    const writeStarted = deferred<void>()
    const blockedWrite = deferred<void>()
    h.writer.send.mockImplementationOnce(() => {
      writeStarted.resolve()
      return blockedWrite.promise
    })
    h.writer.abort.mockImplementationOnce(() => {
      blockedWrite.reject(new Error('writer aborted'))
    })
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 14)
    await writeStarted.promise
    h.emitSessionEvent(h.handle.agent.session, turnEnd(14, { kind: 'completed' }))

    const disposing = h.coordinator.dispose()
    h.idleResult.resolve()
    h.flushResult.resolve(true)

    await disposing
    await running

    expect(h.writer.abort).toHaveBeenCalledOnce()
    expect(h.writer.end).not.toHaveBeenCalled()
    expect(h.releaseTurnInput).toHaveBeenCalledOnce()
  })

  it('keeps lifecycle listeners until a disconnected claimed turn settles during disposal', async () => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 12)
    h.controller.abort(new Error('response closed'))
    h.flushResult.resolve(true)

    const disposing = h.coordinator.dispose()

    expect(h.handle.agent.cancel).toHaveBeenCalledWith({ kind: 'disposed' })
    await expectPending(disposing)
    h.emitSessionEvent(
      h.handle.agent.session,
      turnEnd(12, { kind: 'aborted', reason: { kind: 'disposed' } }),
    )

    await disposing
    await running

    expect(h.handle.agent.whenIdle).not.toHaveBeenCalled()
    expect(h.releaseTurnInput).toHaveBeenCalledOnce()
    expect(h.writer.abort).toHaveBeenCalledOnce()
    expect(h.writer.end).not.toHaveBeenCalled()
  })
})

function chunk(turn: number, type: 'reasoning-delta' | 'text-delta', text: string): SessionEvent {
  return {
    type: 'assistant/chunk',
    data: { turn, step: 1, chunk: { type, index: 0, text } },
  } as SessionEvent
}

function turnEnd(turn: number, reason: object): SessionEvent {
  return { type: 'turn/end', data: { turn, reason } } as SessionEvent
}

async function expectPending(promise: Promise<unknown>): Promise<void> {
  let settled = false
  void promise.finally(() => {
    settled = true
  })
  await Promise.resolve()
  await Promise.resolve()
  expect(settled).toBe(false)
}

async function passMicrotasks(count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) await Promise.resolve()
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
