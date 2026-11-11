import { describe, expect, it, vi } from 'vitest'
import { createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { AcxAgentRuntimeTurnInput, AcxTurnResult } from '@acx/dsh-agent-runtime'
import type { Agent, AgentHandle, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { TurnCoordinator, type ToolProgress, type TurnFailureSnapshot, type TurnStreamEvent } from '../src/turn-coordinator.js'

type UserMessage = ReturnType<typeof createUserMessage>

type Frame = TurnStreamEvent

function createTurnHarness(options: { hasBackend?: boolean; turnTimeoutMs?: number; writeTimeoutMs?: number; heartbeatIntervalMs?: number } = {}) {
  const order: string[] = []
  const frames: Frame[] = []
  const claimListeners = new Set<(payload: { agent: Agent; message: UserMessage; turn: number }) => void>()
  const discardedListeners = new Set<(payload: { agent: Agent; message: UserMessage }) => void>()
  const agentListeners = new Set<(payload: { agent: Agent }) => void>()
  const sessionListeners = new Set<(session: Session, event: SessionEvent) => void>()
  const requestErrorListeners = new Set<(payload: { agent: Agent }, next: () => Promise<RequestErrorAction>) => Promise<RequestErrorAction>>()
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
    heartbeat: vi.fn(async () => { order.push('heartbeat-written') }),
    send: vi.fn(async (frame: Frame) => {
      frames.push(frame)
      if (frame.event === 'assistant.delta') order.push('answer-written')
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
    acxAgentRuntime: { bindTurnInput, hasBackend: options.hasBackend ?? false },
    sessions: {
      flush: vi.fn(async () => {
        order.push('session-flushed')
        return flushResult.promise
      }),
    },
    on(event, listener) {
      if (event === 'agent/request-error') {
        order.push('subscribed-request-error')
        const requestError = listener as (payload: { agent: Agent }, next: () => Promise<RequestErrorAction>) => Promise<RequestErrorAction>
        requestErrorListeners.add(requestError)
        return () => { requestErrorListeners.delete(requestError) }
      }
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
  }, options)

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
    async emitRequestError() {
      for (const listener of requestErrorListeners) {
        await listener({ agent: handle.agent }, async () => ({ kind: 'retry' }))
      }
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
  it.each(['task_list', 'task_activate', 'task_exit'] as const)('projects only safe stages for %s', async (toolName) => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 30)
    const call = toolCall(30, 'Private task call', { name: toolName })
    h.emitSessionEvent(h.handle.agent.session, {
      ...call,
      data: { ...call.data, arguments: JSON.stringify({ taskId: 'Private task ID', instructions: 'Private task instructions' }) },
    })
    const result = toolResult(30, 'Private task call')
    h.emitSessionEvent(h.handle.agent.session, {
      ...result,
      data: {
        ...result.data,
        meta: { acxTaskSopChange: { token: 1, taskId: 'Private task ID' }, instructions: 'Private task instructions' },
      },
    })
    h.emitSessionEvent(h.handle.agent.session, toolCall(30, 'Private failed call', { name: toolName, seq: 5 }))
    h.emitSessionEvent(h.handle.agent.session, toolResult(30, 'Private failed call', { sourceSeq: 5, isError: true }))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(30, { kind: 'blocked' }))
    h.flushResult.resolve(true)
    await running

    expect(h.events().filter(frame => frame.event === 'tool.progress')).toEqual([
      progressFrame(h, 30, 'T1', 'called', 1, toolName),
      progressFrame(h, 30, 'T1', 'completed', 1, toolName),
      progressFrame(h, 30, 'T2', 'called', 1, toolName),
      progressFrame(h, 30, 'T2', 'failed', 1, toolName),
    ])
    expect(JSON.stringify(h.events())).not.toMatch(/Private|acxTaskSopChange|instructions|authorization|delegated-turn-token/u)
    expect(h.events().some(frame => frame.event === 'assistant.delta')).toBe(false)
    expect(h.writer.send).toHaveBeenLastCalledWith(expect.objectContaining({
      event: 'turn.failed', data: expect.objectContaining({ code: 'TURN_BLOCKED' }),
    }))
  })

  it('queues safe tool progress behind acceptance and before the persisted answer', async () => {
    const h = createTurnHarness()
    const accepted = deferred<void>()
    h.writer.send.mockImplementationOnce(() => accepted.promise)
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 30)
    h.emitSessionEvent(h.handle.agent.session, toolCall(30, 'Private provider call ID'))
    h.emitSessionEvent(h.handle.agent.session, toolResult(30, 'Private provider call ID'))
    h.emitSessionEvent(h.handle.agent.session, assistantMessage(30, 'Final reply'))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(30, { kind: 'completed' }))
    await passMicrotasks(20)

    expect(h.writer.send.mock.calls.map(([frame]) => frame.event)).toEqual(['turn.accepted'])
    expect(h.order()).not.toContain('session-flushed')
    accepted.resolve()
    await passMicrotasks(60)
    expect(h.events().filter(frame => frame.event === 'tool.progress')).toEqual([
      progressFrame(h, 30, 'T1', 'called'),
      progressFrame(h, 30, 'T1', 'completed'),
    ])
    expect(h.events().some(frame => frame.event === 'assistant.delta')).toBe(false)
    await expectPending(running)
    h.flushResult.resolve(true)
    await running

    expect(h.writer.send.mock.calls.map(([frame]) => frame.event)).toEqual([
      'turn.accepted', 'tool.progress', 'tool.progress', 'assistant.delta', 'turn.completed',
    ])
    const serialized = JSON.stringify(h.events())
    for (const secret of ['Private', 'delegated-turn-token', 'visitorTier', 'zh-CN', 'query', 'metadata']) {
      expect(serialized).not.toContain(secret)
    }
  })

  it('resumes backpressured progress in order before flushing and publishing the answer', async () => {
    const h = createTurnHarness()
    const progressStarted = deferred<void>()
    const progressWrite = deferred<void>()
    const originalSend = h.writer.send.getMockImplementation()!
    h.writer.send.mockImplementation(async (frame) => {
      await originalSend(frame)
      if (frame.event === 'tool.progress' && frame.data.status === 'called') {
        progressStarted.resolve()
        await progressWrite.promise
      }
    })
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 30)
    h.emitSessionEvent(h.handle.agent.session, toolCall(30, 'backpressured'))
    await progressStarted.promise
    h.emitSessionEvent(h.handle.agent.session, toolResult(30, 'backpressured'))
    h.emitSessionEvent(h.handle.agent.session, assistantMessage(30, 'Final reply'))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(30, { kind: 'completed' }))
    await passMicrotasks(30)

    expect(h.writer.send.mock.calls.map(([frame]) => frame.event)).toEqual(['turn.accepted', 'tool.progress'])
    expect(h.order()).not.toContain('session-flushed')
    await expectPending(running)
    progressWrite.resolve()
    await passMicrotasks(40)
    expect(h.events().filter(frame => frame.event === 'tool.progress')).toEqual([
      progressFrame(h, 30, 'T1', 'called'),
      progressFrame(h, 30, 'T1', 'completed'),
    ])
    expect(h.order()).toContain('session-flushed')
    expect(h.events().some(frame => frame.event === 'assistant.delta' || frame.event === 'turn.completed')).toBe(false)
    await expectPending(running)
    h.flushResult.resolve(true)
    await running
    expect(h.events().map(frame => frame.event)).toEqual([
      'turn.accepted', 'tool.progress', 'tool.progress', 'assistant.delta', 'turn.completed',
    ])
  })

  it('scopes progress to the claimed turn and correlates deduplicated results by step and call', async () => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitSessionEvent(h.handle.agent.session, toolCall(31, 'before-claim'))
    h.emitClaimed(h.followedMessage(), 31)
    h.emitSessionEvent({ id: h.request.sessionId } as Session, toolCall(31, 'other-session'))
    h.emitSessionEvent(h.handle.agent.session, toolCall(30, 'other-turn'))
    h.emitSessionEvent(h.handle.agent.session, toolCall(31, 'unknown-tool', { name: 'private_tool' }))
    h.emitSessionEvent(h.handle.agent.session, toolResult(31, 'unknown-tool'))
    h.emitSessionEvent(h.handle.agent.session, toolResult(31, 'orphan'))
    h.emitSessionEvent(h.handle.agent.session, toolCall(31, 'shared-id'))
    h.emitSessionEvent(h.handle.agent.session, toolCall(31, 'shared-id'))
    h.emitSessionEvent(h.handle.agent.session, toolResult(30, 'shared-id'))
    h.emitSessionEvent(h.handle.agent.session, toolResult(31, 'shared-id', { step: 2 }))
    h.emitSessionEvent(h.handle.agent.session, toolResult(31, 'shared-id'))
    h.emitSessionEvent(h.handle.agent.session, toolResult(31, 'shared-id', { isError: true }))
    h.emitSessionEvent(h.handle.agent.session, toolCall(31, 'shared-id', { step: 2 }))
    h.emitSessionEvent(h.handle.agent.session, toolResult(31, 'shared-id', { step: 2, isError: true }))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(31, { kind: 'blocked' }))
    h.flushResult.resolve(true)
    await running

    expect(h.events().filter(frame => frame.event === 'tool.progress')).toEqual([
      progressFrame(h, 31, 'T1', 'called'),
      progressFrame(h, 31, 'T1', 'completed'),
      progressFrame(h, 31, 'T2', 'called', 2),
      progressFrame(h, 31, 'T2', 'failed', 2),
    ])
    expect(JSON.stringify(h.events())).not.toContain('Private')
    const nextRequest = { ...h.request, requestId: 'next-request' }
    const nextRun = h.coordinator.run(h.handle, nextRequest, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 32)
    h.emitSessionEvent(h.handle.agent.session, toolResult(31, 'shared-id'))
    h.emitSessionEvent(h.handle.agent.session, toolCall(32, 'shared-id'))
    h.emitSessionEvent(h.handle.agent.session, toolResult(32, 'shared-id'))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(32, { kind: 'blocked' }))
    await nextRun

    expect(h.events().filter(frame => frame.event === 'tool.progress').slice(-2)).toEqual([
      { event: 'tool.progress', data: { ...progressFrame(h, 32, 'T1', 'called').data, requestId: nextRequest.requestId } },
      { event: 'tool.progress', data: { ...progressFrame(h, 32, 'T1', 'completed').data, requestId: nextRequest.requestId } },
    ])
  })

  it('ignores result surface rewrites until an appended result arrives', async () => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 33)
    h.emitSessionEvent(h.handle.agent.session, toolCall(33, 'search'))
    const append = toolResult(33, 'search')
    const unmarked = { ...append }
    delete unmarked.surfaceOp
    h.emitSessionEvent(h.handle.agent.session, unmarked)
    h.emitSessionEvent(h.handle.agent.session, { ...append, surfaceOp: { op: 'replace', start: 1, end: 1 } })
    h.emitSessionEvent(h.handle.agent.session, toolResult(33, 'search', { isError: true }))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(33, { kind: 'blocked' }))
    h.flushResult.resolve(true)
    await running

    expect(h.events().filter(frame => frame.event === 'tool.progress')).toEqual([
      progressFrame(h, 33, 'T1', 'called'),
      progressFrame(h, 33, 'T1', 'failed'),
    ])
  })

  it('does not let a reused provider ID attach another tool result to tracked progress', async () => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 33)
    h.emitSessionEvent(h.handle.agent.session, toolCall(33, 'reused', { name: 'private_tool', seq: 1 }))
    h.emitSessionEvent(h.handle.agent.session, toolCall(33, 'reused', { seq: 3 }))
    h.emitSessionEvent(h.handle.agent.session, toolResult(33, 'reused', { sourceSeq: 1, isError: true }))
    h.emitSessionEvent(h.handle.agent.session, { ...toolResult(33, 'reused', { isError: true }), sourceEventSeqs: [1, 3] })
    h.emitSessionEvent(h.handle.agent.session, toolResult(33, 'reused', { sourceSeq: 3 }))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(33, { kind: 'blocked' }))
    h.flushResult.resolve(true)
    await running

    expect(h.events().filter(frame => frame.event === 'tool.progress')).toEqual([
      progressFrame(h, 33, 'T1', 'called'),
      progressFrame(h, 33, 'T1', 'completed'),
    ])
  })

  it('caps progress at 64 calls while still accepting the final response', async () => {
    const h = createTurnHarness({ hasBackend: true })
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 34)
    for (let index = 1; index <= 65; index += 1) {
      h.emitSessionEvent(h.handle.agent.session, toolCall(34, `search-${index}`))
      h.emitSessionEvent(h.handle.agent.session, toolResult(34, `search-${index}`))
    }
    h.emitSessionEvent(h.handle.agent.session, finalCall(34, 'final-after-cap'))
    h.emitSessionEvent(h.handle.agent.session, finalResult(34, 'final-after-cap', plainResult('Final reply')))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(34, { kind: 'completed' }))
    h.flushResult.resolve(true)
    await running

    const progress = h.events().filter(frame => frame.event === 'tool.progress')
    expect(progress).toHaveLength(128)
    expect(progress[0]).toEqual(progressFrame(h, 34, 'T1', 'called'))
    expect(progress.at(-1)).toEqual(progressFrame(h, 34, 'T64', 'completed'))
    expect(h.writer.send).toHaveBeenLastCalledWith({
      event: 'turn.completed', data: { reason: 'completed', result: plainResult('Final reply') },
    })
  })

  it('ignores new progress after turn end and while the terminal write is blocked', async () => {
    const h = createTurnHarness()
    const terminalStarted = deferred<void>()
    const terminalWrite = deferred<void>()
    const originalSend = h.writer.send.getMockImplementation()!
    h.writer.send.mockImplementation(async (frame) => {
      await originalSend(frame)
      if (frame.event === 'turn.failed') {
        terminalStarted.resolve()
        await terminalWrite.promise
      }
    })
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 35)
    h.emitSessionEvent(h.handle.agent.session, toolCall(35, 'before-end'))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(35, { kind: 'blocked' }))
    h.emitSessionEvent(h.handle.agent.session, toolResult(35, 'before-end'))
    h.emitSessionEvent(h.handle.agent.session, toolCall(35, 'after-end'))
    await passMicrotasks(40)
    expect(h.events().filter(frame => frame.event === 'tool.progress')).toEqual([
      progressFrame(h, 35, 'T1', 'called'),
    ])
    h.flushResult.resolve(true)
    await terminalStarted.promise
    h.emitSessionEvent(h.handle.agent.session, toolCall(35, 'after-terminal'))
    h.emitSessionEvent(h.handle.agent.session, toolResult(35, 'before-end'))
    terminalWrite.resolve()
    await running
    h.emitSessionEvent(h.handle.agent.session, toolCall(35, 'after-cleanup'))
    expect(h.events().map(frame => frame.event)).toEqual(['turn.accepted', 'tool.progress', 'turn.failed'])
  })

  it.each(['signal', 'dispose'] as const)('drops queued progress on %s without skipping persistence', async (mode) => {
    const h = createTurnHarness()
    const progressStarted = deferred<void>()
    const progressWrite = deferred<void>()
    const originalSend = h.writer.send.getMockImplementation()!
    h.writer.send.mockImplementation(async (frame) => {
      await originalSend(frame)
      if (frame.event === 'tool.progress') {
        progressStarted.resolve()
        await progressWrite.promise
      }
    })
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 36)
    h.emitSessionEvent(h.handle.agent.session, toolCall(36, 'first'))
    await progressStarted.promise
    h.emitSessionEvent(h.handle.agent.session, toolResult(36, 'first'))
    h.emitSessionEvent(h.handle.agent.session, toolCall(36, 'queued'))
    let closing: Promise<void> | undefined
    if (mode === 'signal') h.controller.abort()
    else closing = h.coordinator.dispose()
    h.emitSessionEvent(h.handle.agent.session, toolCall(36, 'after-close'))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(36, { kind: 'completed' }))
    progressWrite.resolve()
    h.idleResult.resolve()
    await passMicrotasks(40)

    expect(h.events().filter(frame => frame.event === 'tool.progress')).toEqual([
      progressFrame(h, 36, 'T1', 'called'),
    ])
    expect(h.releaseTurnInput).not.toHaveBeenCalled()
    await expectPending(running)
    h.flushResult.resolve(true)
    await closing
    await running
    expect(h.writer.end).not.toHaveBeenCalled()
    expect(h.releaseTurnInput).toHaveBeenCalledOnce()
  })

  it.each(['reject', 'timeout'] as const)('retains exact-turn and flush barriers when progress writes %s', async (failure) => {
    vi.useFakeTimers()
    try {
      const h = createTurnHarness({ writeTimeoutMs: 5 })
      const progressStarted = deferred<void>()
      const blocked = deferred<void>()
      const originalSend = h.writer.send.getMockImplementation()!
      h.writer.send.mockImplementation(async (frame) => {
        if (frame.event !== 'tool.progress') return originalSend(frame)
        progressStarted.resolve()
        if (failure === 'reject') throw new Error('Private transport error')
        await blocked.promise
      })
      const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
      h.emitClaimed(h.followedMessage(), 37)
      h.emitSessionEvent(h.handle.agent.session, toolCall(37, 'failed-write'))
      await progressStarted.promise
      await vi.advanceTimersByTimeAsync(5)
      expect(h.writer.abort).toHaveBeenCalled()
      expect(h.releaseTurnInput).not.toHaveBeenCalled()
      expect(h.order()).not.toContain('session-flushed')
      h.emitSessionEvent(h.handle.agent.session, toolCall(37, 'late-call'))
      h.emitSessionEvent(h.handle.agent.session, turnEnd(37, { kind: 'completed' }))
      await passMicrotasks(40)
      expect(h.order()).toContain('session-flushed')
      await expectPending(running)
      h.flushResult.resolve(true)
      await running
      blocked.resolve()

      expect(h.writer.send.mock.calls.map(([frame]) => frame.event)).toEqual(['turn.accepted', 'tool.progress'])
      expect(h.writer.end).not.toHaveBeenCalled()
      expect(h.releaseTurnInput).toHaveBeenCalledOnce()
      expect(h.handle.agent.cancel).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends default-interval heartbeats during execution and flush, then stops at the terminal event', async () => {
    vi.useFakeTimers()
    try {
      const h = createTurnHarness()
      const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
      h.emitClaimed(h.followedMessage(), 1)
      await vi.advanceTimersByTimeAsync(14_999)
      expect(h.writer.heartbeat).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(h.writer.heartbeat).toHaveBeenCalledOnce()

      h.emitSessionEvent(h.handle.agent.session, assistantMessage(1, 'Final answer'))
      h.emitSessionEvent(h.handle.agent.session, turnEnd(1, { kind: 'completed' }))
      await vi.advanceTimersByTimeAsync(15_000)
      expect(h.writer.heartbeat).toHaveBeenCalledTimes(2)
      expect(h.events().some(frame => frame.event === 'turn.completed')).toBe(false)
      h.flushResult.resolve(true)
      await running
      await vi.advanceTimersByTimeAsync(30_000)

      expect(h.writer.heartbeat).toHaveBeenCalledTimes(2)
      expect(h.handle.agent.cancel).not.toHaveBeenCalled()
      expect(h.writer.send).toHaveBeenLastCalledWith({
        event: 'turn.completed', data: { reason: 'completed', result: plainResult('Final answer') },
      })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['accepted', 'heartbeat'] as const)('does not accumulate heartbeats behind a blocked %s write', async (blockedKind) => {
    vi.useFakeTimers()
    try {
      const h = createTurnHarness({ heartbeatIntervalMs: 5, writeTimeoutMs: 1_000 })
      const blocked = deferred<void>()
      if (blockedKind === 'accepted') h.writer.send.mockImplementationOnce(() => blocked.promise)
      else h.writer.heartbeat.mockImplementationOnce(() => blocked.promise)
      const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
      h.emitClaimed(h.followedMessage(), 2)
      await vi.advanceTimersByTimeAsync(50)
      expect(h.writer.heartbeat).toHaveBeenCalledTimes(blockedKind === 'accepted' ? 0 : 1)

      blocked.resolve()
      await passMicrotasks(20)
      expect(h.writer.heartbeat).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(5)
      expect(h.writer.heartbeat).toHaveBeenCalledTimes(2)
      h.emitSessionEvent(h.handle.agent.session, turnEnd(2, { kind: 'completed' }))
      h.flushResult.resolve(true)
      await running
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not schedule heartbeats while the terminal event is backpressured', async () => {
    vi.useFakeTimers()
    try {
      const h = createTurnHarness({ heartbeatIntervalMs: 5, writeTimeoutMs: 1_000 })
      const terminalStarted = deferred<void>()
      const terminalWrite = deferred<void>()
      h.writer.send.mockImplementation(async (frame) => {
        if (frame.event === 'turn.failed' || frame.event === 'turn.completed') {
          terminalStarted.resolve()
          await terminalWrite.promise
        }
      })
      const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
      h.emitClaimed(h.followedMessage(), 3)
      h.emitSessionEvent(h.handle.agent.session, turnEnd(3, { kind: 'completed' }))
      h.flushResult.resolve(true)
      await terminalStarted.promise
      await vi.advanceTimersByTimeAsync(50)
      expect(h.writer.heartbeat).not.toHaveBeenCalled()

      terminalWrite.resolve()
      await running
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['signal', 'dispose'] as const)('stops heartbeats immediately on %s while retaining persistence barriers', async (mode) => {
    vi.useFakeTimers()
    try {
      const h = createTurnHarness({ heartbeatIntervalMs: 5 })
      const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
      h.emitClaimed(h.followedMessage(), 4)
      await vi.advanceTimersByTimeAsync(5)
      let disposing: Promise<void> | undefined
      if (mode === 'signal') h.controller.abort()
      else disposing = h.coordinator.dispose()
      await vi.advanceTimersByTimeAsync(50)
      expect(h.writer.heartbeat).toHaveBeenCalledOnce()
      await expectPending(running)

      if (mode === 'signal') h.emitSessionEvent(h.handle.agent.session, turnEnd(4, { kind: 'completed' }))
      else h.idleResult.resolve()
      h.flushResult.resolve(true)
      await disposing
      await running
      expect(h.releaseTurnInput).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['reject', 'timeout'] as const)('closes a %s heartbeat without skipping exact-turn and flush barriers', async (failure) => {
    vi.useFakeTimers()
    try {
      const h = createTurnHarness({ heartbeatIntervalMs: 5, writeTimeoutMs: 5 })
      if (failure === 'reject') h.writer.heartbeat.mockRejectedValueOnce(new Error('private stream failure'))
      else h.writer.heartbeat.mockImplementationOnce(() => new Promise<void>(() => {}))
      const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
      h.emitClaimed(h.followedMessage(), 5)
      await vi.advanceTimersByTimeAsync(10)
      expect(h.writer.abort).toHaveBeenCalled()
      expect(h.handle.agent.cancel).not.toHaveBeenCalled()
      await expectPending(running)
      h.emitSessionEvent(h.handle.agent.session, turnEnd(5, { kind: 'completed' }))
      await passMicrotasks(20)
      await expectPending(running)
      h.flushResult.resolve(true)
      await running
      await vi.advanceTimersByTimeAsync(20)

      expect(h.writer.heartbeat).toHaveBeenCalledOnce()
      expect(h.writer.end).not.toHaveBeenCalled()
      expect(h.releaseTurnInput).toHaveBeenCalledOnce()
      expect(h.events().map(frame => frame.event)).toEqual(['turn.accepted'])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('allows heartbeats to be disabled', async () => {
    vi.useFakeTimers()
    try {
      const h = createTurnHarness({ heartbeatIntervalMs: 0 })
      const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(h.writer.heartbeat).not.toHaveBeenCalled()
      h.controller.abort()
      h.flushResult.resolve(true)
      await running
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
    'rejects invalid heartbeat interval %s', (heartbeatIntervalMs) => {
      expect(() => createTurnHarness({ heartbeatIntervalMs })).toThrow(/heartbeatIntervalMs/)
    },
  )

  it('binds ingress input only after the exact message is claimed and releases it after completion', async () => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)

    expect(h.order().slice(0, 6)).toEqual([
      'subscribed-request-error',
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
    h.emitSessionEvent(h.handle.agent.session, assistantMessage(7, 'hello there'))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(7, { kind: 'completed' }))
    h.flushResult.resolve(true)
    await running

    expect(h.events()).toEqual([
      { event: 'turn.accepted', data: { requestId: h.request.requestId, sessionId: h.request.sessionId, turnId: 7 } },
      { event: 'assistant.delta', data: { text: 'hello there' } },
      { event: 'turn.completed', data: { reason: 'completed', result: plainResult('hello there') } },
    ])
    expect(h.handle.agent.whenIdle).not.toHaveBeenCalled()
    expect(h.releaseTurnInput).toHaveBeenCalledOnce()
    expect(h.order().slice(-6)).toEqual([
      'sse-drained',
      'session-flushed',
      'answer-written',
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

  it('ignores abandoned chunks and publishes accepted text only after persistence', async () => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 2)
    h.emitSessionEvent(h.handle.agent.session, chunk(2, 'text-delta', 'abandoned partial attempt'))
    h.emitSessionEvent(h.handle.agent.session, assistantMessage(2, 'accepted answer'))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(2, { kind: 'completed' }))
    await passMicrotasks(20)

    expect(h.events().filter(event => event.event === 'assistant.delta')).toEqual([])
    expect(h.order()).toContain('session-flushed')
    await expectPending(running)
    h.flushResult.resolve(true)
    await running

    expect(h.events().filter(event => event.event === 'assistant.delta')).toEqual([
      { event: 'assistant.delta', data: { text: 'accepted answer' } },
    ])
    expect(JSON.stringify(h.events())).not.toContain('abandoned partial attempt')
    expect(h.order().indexOf('session-flushed')).toBeLessThan(h.order().indexOf('answer-written'))
  })

  it('supports accepted messages from providers that emit no raw chunks', async () => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 2)
    h.emitSessionEvent(h.handle.agent.session, assistantMessage(2, 'Non-streaming reply', {
      usage: { inputTokens: 5, outputTokens: 3 },
    }))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(2, { kind: 'completed' }))
    h.flushResult.resolve(true)
    await running

    expect(h.writer.send).toHaveBeenLastCalledWith({
      event: 'turn.completed',
      data: {
        reason: 'completed',
        result: { ...plainResult('Non-streaming reply'), usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } },
      },
    })
  })

  it('publishes finalize metadata as the authority and sums accepted-step usage once', async () => {
    const h = createTurnHarness({ hasBackend: true })
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    const result: AcxTurnResult = {
      kind: 'answer', answer: 'Refund😀', evidenceStatus: 'nonempty', usage: null,
      citations: [{
        citationId: 'K1', chunkId: '10', documentId: '20', knowledgeBaseId: '30',
        documentName: 'Refund policy', text: 'Refunds are supported.', score: 0.9,
        anchors: [{ responseIndex: 0, textOffset: 7 }],
      }],
    }
    h.emitClaimed(h.followedMessage(), 4)
    const firstStep = assistantMessage(4, 'I will look this up.', {
      usage: { inputTokens: 3, cacheReadTokens: 2, outputTokens: 4 },
    })
    h.emitSessionEvent(h.handle.agent.session, firstStep)
    h.emitSessionEvent(h.handle.agent.session, firstStep)
    h.emitSessionEvent(h.handle.agent.session, assistantMessage(4, '', {
      step: 2, usage: { inputTokens: 6, cacheWriteTokens: 1, outputTokens: 2 },
    }))
    h.emitSessionEvent(h.handle.agent.session, finalCall(4, 'final-1'))
    h.emitSessionEvent(h.handle.agent.session, finalResult(4, 'final-1', result))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(4, { kind: 'completed' }))
    h.flushResult.resolve(true)
    await running

    expect(h.events().filter(event => event.event === 'assistant.delta')).toEqual([
      { event: 'assistant.delta', data: { text: 'Refund😀' } },
    ])
    expect(h.events().filter(event => event.event === 'tool.progress')).toEqual([
      progressFrame(h, 4, 'T1', 'called', 2, 'finalize_response'),
      progressFrame(h, 4, 'T1', 'completed', 2, 'finalize_response'),
    ])
    expect(h.writer.send).toHaveBeenLastCalledWith({
      event: 'turn.completed',
      data: { reason: 'completed', result: { ...result, usage: { inputTokens: 12, outputTokens: 6, totalTokens: 18 } } },
    })
    expect(JSON.stringify(h.events())).not.toContain('I will look this up')
  })

  it('reports unknown usage after a failed model attempt even if the retry reports counts', async () => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 4)
    h.emitSessionEvent(h.handle.agent.session, chunk(4, 'text-delta', 'failed attempt'))
    await h.emitRequestError()
    h.emitSessionEvent(h.handle.agent.session, assistantMessage(4, 'Recovered answer', {
      usage: { inputTokens: 3, outputTokens: 2 },
    }))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(4, { kind: 'completed' }))
    h.flushResult.resolve(true)
    await running

    expect(h.writer.send).toHaveBeenLastCalledWith({
      event: 'turn.completed', data: { reason: 'completed', result: plainResult('Recovered answer') },
    })
  })

  it.each(['missing', 'unmatched', 'failed', 'malformed'] as const)(
    'fails closed for a backend turn with %s final metadata',
    async (caseName) => {
      const h = createTurnHarness({ hasBackend: true })
      const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
      h.emitClaimed(h.followedMessage(), 5)
      h.emitSessionEvent(h.handle.agent.session, assistantMessage(5, 'Unvalidated prose'))
      if (caseName !== 'missing') {
        h.emitSessionEvent(h.handle.agent.session, finalCall(5, 'final-1'))
        h.emitSessionEvent(h.handle.agent.session, finalResult(
          5,
          caseName === 'unmatched' ? 'other-call' : 'final-1',
          caseName === 'malformed' ? { ...plainResult('Reply'), documentUrl: 'https://private.example.test' } : plainResult('Reply'),
          caseName === 'failed',
        ))
      }
      h.emitSessionEvent(h.handle.agent.session, turnEnd(5, { kind: 'completed' }))
      h.flushResult.resolve(true)
      await running

      expect(h.events().some(event => event.event === 'assistant.delta')).toBe(false)
      expect(h.writer.send).toHaveBeenLastCalledWith({
        event: 'turn.failed',
        data: { code: 'FINAL_RESPONSE_MISSING', message: 'turn produced no validated final response', retryable: false, snapshot: failureSnapshot(h, 5) },
      })
    },
  )

  it('cancels at the deadline but retains the exact turn and flush barriers', async () => {
    vi.useFakeTimers()
    try {
      const h = createTurnHarness({ turnTimeoutMs: 10 })
      const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
      h.emitClaimed(h.followedMessage(), 6)
      await vi.advanceTimersByTimeAsync(10)

      expect(h.handle.agent.cancel).toHaveBeenCalledWith({ kind: 'hook', reason: 'ACX turn deadline exceeded' })
      await expectPending(running)
      h.emitSessionEvent(h.handle.agent.session, turnEnd(6, {
        kind: 'aborted', reason: { kind: 'hook', reason: 'ACX turn deadline exceeded' },
      }))
      await passMicrotasks(20)
      expect(h.events().some(event => event.event === 'turn.failed')).toBe(false)
      h.flushResult.resolve(true)
      await running

      expect(h.writer.send).toHaveBeenLastCalledWith({
        event: 'turn.failed',
        data: { code: 'TURN_TIMEOUT', message: 'turn deadline exceeded', retryable: false, snapshot: failureSnapshot(h, 6) },
      })
      expect(h.releaseTurnInput).toHaveBeenCalledOnce()
      expect(h.order().indexOf('session-flushed')).toBeLessThan(h.order().indexOf('terminal-written'))
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('removes only its pending message at the deadline before claim', async () => {
    vi.useFakeTimers()
    try {
      const h = createTurnHarness({ turnTimeoutMs: 10 })
      const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
      h.flushResult.resolve(true)
      await vi.advanceTimersByTimeAsync(10)
      await running

      expect(h.removePending).toHaveBeenCalledWith(h.followedMessage().id)
      expect(h.handle.agent.cancel).not.toHaveBeenCalled()
      expect(h.bindTurnInput).not.toHaveBeenCalled()
      expect(h.writer.send).toHaveBeenLastCalledWith({
        event: 'turn.failed',
        data: { code: 'TURN_TIMEOUT', message: 'turn deadline exceeded', retryable: false, snapshot: failureSnapshot(h, null) },
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears the execution deadline at turn end while retaining the persistence barrier', async () => {
    vi.useFakeTimers()
    try {
      const h = createTurnHarness({ turnTimeoutMs: 10 })
      const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
      h.emitClaimed(h.followedMessage(), 6)
      h.emitSessionEvent(h.handle.agent.session, assistantMessage(6, 'Accepted answer'))
      h.emitSessionEvent(h.handle.agent.session, turnEnd(6, { kind: 'completed' }))
      await vi.advanceTimersByTimeAsync(20)

      expect(h.handle.agent.cancel).not.toHaveBeenCalled()
      expect(h.releaseTurnInput).not.toHaveBeenCalled()
      expect(h.events().some(event => event.event === 'assistant.delta')).toBe(false)
      await expectPending(running)
      h.flushResult.resolve(true)
      await running
      expect(h.releaseTurnInput).toHaveBeenCalledOnce()
      expect(h.writer.send).toHaveBeenLastCalledWith({
        event: 'turn.completed', data: { reason: 'completed', result: plainResult('Accepted answer') },
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts a stalled accepted write without skipping the turn end and persistence barriers', async () => {
    vi.useFakeTimers()
    try {
      const h = createTurnHarness({ writeTimeoutMs: 5 })
      const blocked = deferred<void>()
      h.writer.send.mockImplementationOnce(() => blocked.promise)
      const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
      h.emitClaimed(h.followedMessage(), 7)
      await passMicrotasks(5)
      h.emitSessionEvent(h.handle.agent.session, turnEnd(7, { kind: 'completed' }))
      h.flushResult.resolve(true)
      await vi.advanceTimersByTimeAsync(5)
      await running

      expect(h.writer.abort).toHaveBeenCalled()
      expect(h.writer.end).not.toHaveBeenCalled()
      expect(h.order()).toContain('session-flushed')
      expect(h.releaseTurnInput).toHaveBeenCalledOnce()
      expect(h.events()).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits for persistence when drain rejects independently of successful sends', async () => {
    const h = createTurnHarness()
    h.writer.drain.mockRejectedValueOnce(new Error('private drain failure'))
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 8)
    h.emitSessionEvent(h.handle.agent.session, assistantMessage(8, 'Must remain unpublished'))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(8, { kind: 'completed' }))
    await passMicrotasks(30)

    expect(h.writer.abort).toHaveBeenCalledOnce()
    expect(h.order()).toContain('session-flushed')
    expect(h.releaseTurnInput).not.toHaveBeenCalled()
    await expectPending(running)
    expect(h.events().map(frame => frame.event)).toEqual(['turn.accepted'])

    h.flushResult.resolve(true)
    await running
    expect(h.events().map(frame => frame.event)).toEqual(['turn.accepted'])
    expect(h.writer.end).not.toHaveBeenCalled()
    expect(h.releaseTurnInput).toHaveBeenCalledOnce()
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
      { event: 'turn.failed', data: { code: 'TURN_ABORTED', message: 'turn aborted', retryable: false, snapshot: failureSnapshot(h, null) } },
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
      { event: 'turn.failed', data: { code: 'TURN_ABORTED', message: 'turn aborted', retryable: false, snapshot: failureSnapshot(h, 11) } },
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
      data: { code: 'PERSISTENCE_ERROR', message: 'session persistence is unavailable', retryable: false, snapshot: failureSnapshot(h, 3, 'failed') },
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
      data: { code, message, retryable: false, snapshot: failureSnapshot(h, 5) },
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
      data: { code: 'PERSISTENCE_ERROR', message: 'session persistence is unavailable', retryable: false, snapshot: failureSnapshot(h, 4, 'failed') },
    })
    expect(h.events().filter(frame => frame.event === 'turn.failed' || frame.event === 'turn.completed')).toEqual([
      {
        event: 'turn.failed',
        data: { code: 'PERSISTENCE_ERROR', message: 'session persistence is unavailable', retryable: false, snapshot: failureSnapshot(h, 4, 'failed') },
      },
    ])
  })

  it('freezes a scoped failure snapshot only after persistence confirms the turn', async () => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 20)
    const firstStep = assistantMessage(20, 'Private unvalidated answer', {
      usage: { inputTokens: 3, cacheReadTokens: 2, outputTokens: 4 },
    })
    h.emitSessionEvent(h.handle.agent.session, firstStep)
    h.emitSessionEvent(h.handle.agent.session, firstStep)
    h.emitSessionEvent(h.handle.agent.session, assistantMessage(20, '', {
      step: 2, usage: { inputTokens: 6, cacheWriteTokens: 1, outputTokens: 2 },
    }))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(20, { kind: 'error', error: { message: 'Private model error' } }))
    await passMicrotasks(20)
    expect(h.order()).toContain('session-flushed')
    expect(h.events().some(frame => frame.event === 'turn.failed')).toBe(false)
    await expectPending(running)
    h.flushResult.resolve(true)
    await running

    const snapshot = h.events().find(frame => frame.event === 'turn.failed')?.data.snapshot
    const expected = { ...failureSnapshot(h, 20), usage: { inputTokens: 12, outputTokens: 6, totalTokens: 18 } }
    expect(snapshot).toEqual(expected)
    expect(Object.isFrozen(snapshot)).toBe(true)
    expect(Object.isFrozen(snapshot?.usage)).toBe(true)
    const serialized = JSON.stringify(h.events())
    for (const secret of ['Private unvalidated answer', 'Private model error', 'delegated-turn-token', 'visitorTier', 'zh-CN']) {
      expect(serialized).not.toContain(secret)
    }

    const nextRequest = { ...h.request, requestId: 'req-next-turn' }
    const nextRun = h.coordinator.run(h.handle, nextRequest, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 21)
    h.emitSessionEvent(h.handle.agent.session, turnEnd(21, { kind: 'blocked' }))
    await nextRun
    expect(h.writer.send).toHaveBeenLastCalledWith({
      event: 'turn.failed',
      data: {
        code: 'TURN_BLOCKED', message: 'turn blocked', retryable: false,
        snapshot: { ...failureSnapshot(h, 21), requestId: nextRequest.requestId },
      },
    })
    expect(snapshot).toEqual(expected)
  })

  it.each(['missing', 'rejected'] as const)('reports validated output without exposing it when persistence is %s', async (failure) => {
    const h = createTurnHarness({ hasBackend: true })
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 22)
    h.emitSessionEvent(h.handle.agent.session, finalCall(22, 'final-private'))
    h.emitSessionEvent(h.handle.agent.session, finalResult(22, 'final-private', {
      kind: 'answer', answer: 'Private validated answer', evidenceStatus: 'nonempty', usage: null,
      citations: [{
        citationId: 'K1', chunkId: '10', documentId: '20', knowledgeBaseId: '30',
        documentName: 'Private document', text: 'Private evidence', score: 0.9,
        anchors: [{ responseIndex: 0, textOffset: 24 }],
      }],
    }))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(22, { kind: 'completed' }))
    if (failure === 'missing') h.flushResult.resolve(false)
    else h.flushResult.reject(new Error('Private persistence error'))
    await running

    expect(h.writer.send).toHaveBeenLastCalledWith({
      event: 'turn.failed',
      data: {
        code: 'PERSISTENCE_ERROR', message: 'session persistence is unavailable', retryable: false,
        snapshot: { ...failureSnapshot(h, 22, 'failed'), hasValidatedResponse: true },
      },
    })
    expect(h.events().some(frame => frame.event === 'assistant.delta')).toBe(false)
    expect(JSON.stringify(h.events())).not.toContain('Private')
  })

  it.each(['zero', 'missing', 'incomplete', 'retry'] as const)('preserves %s usage in failure snapshots', async (caseName) => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 23)
    if (caseName === 'retry') await h.emitRequestError()
    h.emitSessionEvent(h.handle.agent.session, assistantMessage(23, '',
      caseName === 'missing' ? {} : { usage: { inputTokens: 0, outputTokens: 0 } }))
    if (caseName === 'incomplete') h.emitSessionEvent(h.handle.agent.session, assistantMessage(23, '', { step: 2 }))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(23, { kind: 'max-tokens' }))
    h.flushResult.resolve(true)
    await running

    expect(h.writer.send).toHaveBeenLastCalledWith({
      event: 'turn.failed',
      data: {
        code: 'TURN_MAX_TOKENS', message: 'turn reached the token limit', retryable: false,
        snapshot: {
          ...failureSnapshot(h, 23),
          usage: caseName === 'zero' ? { inputTokens: 0, outputTokens: 0, totalTokens: 0 } : null,
        },
      },
    })
  })

  it('does not claim persistence for a failure before the message is enqueued', async () => {
    const h = createTurnHarness()
    vi.mocked(h.handle.agent.followup).mockImplementationOnce(() => { throw new Error('Private enqueue error') })
    await h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)

    expect(h.writer.send).toHaveBeenLastCalledWith({
      event: 'turn.failed',
      data: {
        code: 'INTERNAL_ERROR', message: 'turn failed unexpectedly', retryable: false,
        snapshot: failureSnapshot(h, null, 'not_attempted'),
      },
    })
    expect(h.order()).not.toContain('session-flushed')
  })

  it.each([
    ['completed', 'send'], ['failed', 'send'], ['completed', 'end'], ['failed', 'end'],
  ] as const)('does not add another terminal event when %s %s fails', async (terminal, operation) => {
    const h = createTurnHarness()
    if (operation === 'send') {
      h.writer.send.mockImplementation(async (frame) => {
        if (frame.event === 'turn.completed' || frame.event === 'turn.failed') throw new Error('closed terminal writer')
      })
    } else h.writer.end.mockRejectedValueOnce(new Error('closed response'))
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 24)
    h.emitSessionEvent(h.handle.agent.session, assistantMessage(24, 'Final answer'))
    h.emitSessionEvent(h.handle.agent.session, turnEnd(24, { kind: terminal === 'completed' ? 'completed' : 'blocked' }))
    h.flushResult.resolve(true)
    await running

    expect(h.writer.send.mock.calls.map(([frame]) => frame.event)).toEqual(terminal === 'completed'
      ? ['turn.accepted', 'assistant.delta', 'turn.completed']
      : ['turn.accepted', 'turn.failed'])
    expect(h.writer.abort).toHaveBeenCalledOnce()
    expect(h.writer.end).toHaveBeenCalledTimes(operation === 'end' ? 1 : 0)
    expect(h.releaseTurnInput).toHaveBeenCalledOnce()
    expect(h.handle.agent.cancel).not.toHaveBeenCalled()
    expect(h.handle.agent.whenIdle).not.toHaveBeenCalled()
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

    expect(h.handle.agent.whenIdle).toHaveBeenCalledOnce()
    expect(h.releaseTurnInput).toHaveBeenCalledOnce()
    expect(h.writer.abort).toHaveBeenCalledOnce()
    expect(h.writer.end).not.toHaveBeenCalled()
  })

  it('uses the real shutdown idle barrier when a disconnected turn can no longer deliver turn/end', async () => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 16)
    h.controller.abort(new Error('response closed'))
    const disposing = h.coordinator.dispose()
    expect(h.coordinator.dispose()).toBe(disposing)
    await passMicrotasks(10)

    expect(h.handle.agent.cancel).toHaveBeenCalledOnce()
    expect(h.handle.agent.whenIdle).toHaveBeenCalledOnce()
    expect(h.order()).not.toContain('session-flushed')
    await expectPending(disposing)
    h.idleResult.resolve()
    await passMicrotasks(20)
    expect(h.order()).toContain('session-flushed')
    expect(h.releaseTurnInput).not.toHaveBeenCalled()
    await expectPending(disposing)

    h.flushResult.resolve(true)
    await disposing
    await running
    expect(h.releaseTurnInput).toHaveBeenCalledOnce()
  })

  it.each(['missing', 'rejected'] as const)('reports incomplete shutdown when persistence is %s', async (failure) => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 17)
    const disposing = h.coordinator.dispose()
    const rejected = expect(disposing).rejects.toThrow('turn coordinator shutdown did not complete safely')
    h.idleResult.resolve()
    if (failure === 'missing') h.flushResult.resolve(false)
    else h.flushResult.reject(new Error('private persistence error'))

    await rejected
    await running
    await expect(h.coordinator.dispose()).rejects.toThrow('turn coordinator shutdown did not complete safely')
    expect(h.writer.end).not.toHaveBeenCalled()
  })

  it('reports failed shutdown without pretending an idle error completed persistence', async () => {
    const h = createTurnHarness()
    const running = h.coordinator.run(h.handle, h.request, h.writer, h.signal, h.turnInput)
    h.emitClaimed(h.followedMessage(), 18)
    const disposing = h.coordinator.dispose()
    const rejected = expect(disposing).rejects.toThrow('turn coordinator shutdown did not complete safely')
    h.idleResult.reject(new Error('private idle error'))

    await rejected
    await running
    expect(h.order()).not.toContain('session-flushed')
    expect(h.writer.end).not.toHaveBeenCalled()
  })
})

function chunk(turn: number, type: 'reasoning-delta' | 'text-delta', text: string): SessionEvent {
  return {
    type: 'assistant/chunk',
    data: { turn, step: 1, chunk: { type, index: 0, text } },
  } as SessionEvent
}

function assistantMessage(turn: number, text: string, options: {
  step?: number
  interrupted?: boolean
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }
} = {}): SessionEvent {
  return {
    type: 'assistant/message',
    data: {
      turn,
      step: options.step ?? 1,
      message: { role: 'assistant', content: [{ type: 'text', text }] },
      ...(options.interrupted === undefined ? {} : { interrupted: options.interrupted }),
      ...(options.usage === undefined ? {} : { usage: options.usage }),
    },
  } as SessionEvent
}

function finalCall(turn: number, callId: string): SessionEvent {
  return toolCall(turn, callId, { name: 'finalize_response', step: 2 })
}

function finalResult(turn: number, callId: string, result: unknown, isError = false): SessionEvent {
  return {
    type: 'tool/result',
    seq: 2,
    time: 0,
    surfaceOp: 'append',
    sourceEventSeqs: [1],
    data: {
      turn,
      step: 2,
      message: createToolResultMessage({ callId: ToolCallId(callId), isError, content: [{ type: 'text', text: 'Response accepted.' }] }),
      meta: { acxFinalResponse: result },
    },
  } as SessionEvent
}

function toolCall(turn: number, callId: string, options: { step?: number; name?: string; seq?: number } = {}): SessionEvent<'tool/call'> {
  return {
    type: 'tool/call', seq: options.seq ?? 1, time: 0,
    data: {
      turn, step: options.step ?? 1, callId: ToolCallId(callId), name: options.name ?? 'knowledge_search',
      arguments: JSON.stringify({ query: 'Private query', authorization: 'Bearer delegated-turn-token' }),
    },
  }
}

function toolResult(turn: number, callId: string, options: { step?: number; isError?: boolean; sourceSeq?: number } = {}): SessionEvent<'tool/result'> {
  return {
    type: 'tool/result', seq: (options.sourceSeq ?? 1) + 1, time: 0, surfaceOp: 'append', sourceEventSeqs: [options.sourceSeq ?? 1],
    data: {
      turn, step: options.step ?? 1,
      message: createToolResultMessage({
        callId: ToolCallId(callId), isError: options.isError ?? false,
        content: [{ type: 'text', text: 'Private retrieved text' }],
      }),
      meta: { source: 'Private document', metadata: 'Private metadata' },
      ...(options.isError ? { error: { name: 'Private error', code: 'KNOWLEDGE_ACCESS_DENIED' } } : {}),
    },
  }
}

function progressFrame(
  h: ReturnType<typeof createTurnHarness>,
  turnId: number,
  toolCallId: string,
  status: 'called' | 'completed' | 'failed',
  step = 1,
  toolName: ToolProgress['toolName'] = 'knowledge_search',
): Extract<TurnStreamEvent, { event: 'tool.progress' }> {
  return {
    event: 'tool.progress',
    data: {
      requestId: h.request.requestId, sessionId: h.request.sessionId, turnId,
      step, toolCallId, toolName, status,
    },
  }
}

function plainResult(answer: string): AcxTurnResult {
  return { kind: 'social', answer, citations: [], evidenceStatus: 'not_searched', usage: null }
}

function failureSnapshot(
  h: ReturnType<typeof createTurnHarness>,
  turnId: number | null,
  persistence: TurnFailureSnapshot['persistence'] = 'confirmed',
): TurnFailureSnapshot {
  return {
    requestId: h.request.requestId,
    sessionId: h.request.sessionId,
    turnId,
    persistence,
    hasValidatedResponse: false,
    usage: null,
  }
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
