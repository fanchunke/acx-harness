import { describe, expect, it, vi } from 'vitest'
import { AppId, TenantId, UserId } from '@acx/dsh-agent-runtime'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import {
  SessionBindingStoreMismatchError,
  type SessionBindingStore,
} from '../src/binding-store.js'
import type { AcxTurnBinding } from '../src/protocol.js'
import {
  SessionAgentBusyError,
  SessionBindingMismatchError,
  SessionBindingUnverifiedError,
  SessionPool,
  type SessionPoolContext,
  type SessionPoolOptions,
  type SessionSetupFactory,
} from '../src/session-pool.js'

const DEFAULT_BINDING: AcxTurnBinding = {
  tenantId: TenantId('tenant-1'),
  appId: AppId('support-app'),
  userId: UserId('user-1'),
  channel: 'web',
}

function binding(overrides: {
  tenantId?: string
  appId?: string
  userId?: string
  channel?: string
} = {}): AcxTurnBinding {
  return {
    tenantId: TenantId(overrides.tenantId ?? DEFAULT_BINDING.tenantId),
    appId: AppId(overrides.appId ?? DEFAULT_BINDING.appId),
    userId: UserId(overrides.userId ?? DEFAULT_BINDING.userId),
    channel: overrides.channel ?? DEFAULT_BINDING.channel,
  }
}

interface SessionPoolHarnessOptions {
  resumeError?: Error
  inspectError?: Error
  createGate?: Deferred<FakeHandle>
  setupFactory?: SessionSetupFactory
  bindingStoreBinding?: AcxTurnBinding | null
  cache?: Pick<SessionPoolOptions, 'maxCachedSessions' | 'idleTimeoutMs' | 'sweepIntervalMs'>
}

interface FakeHandle extends AgentHandle {
  readonly disposeMock: ReturnType<typeof vi.fn<() => Promise<void>>>
}

function createFakeHandle(sessionId: string): FakeHandle {
  const agent = {
    session: { id: sessionId },
    status: 'idle',
    inbox: { hasPending: false },
    cancel: vi.fn(),
    whenIdle: vi.fn(async () => {}),
  } as unknown as Agent
  const disposeMock = vi.fn(async () => {})
  return { agent, dispose: disposeMock, disposeMock } as FakeHandle
}

function createSessionPoolHarness(options: SessionPoolHarnessOptions = {}): {
  pool: SessionPool
  agents: {
    create: ReturnType<typeof vi.fn>
    resume: ReturnType<typeof vi.fn>
    get: ReturnType<typeof vi.fn>
  }
  bindingStore: {
    initialize: ReturnType<typeof vi.fn>
    lookup: ReturnType<typeof vi.fn>
    claim: ReturnType<typeof vi.fn>
  }
  sessionPersistence: {
    inspect: ReturnType<typeof vi.fn>
  }
  sessions: {
    flush: ReturnType<typeof vi.fn<SessionPoolContext['sessions']['flush']>>
  }
  operations: string[]
  handles: FakeHandle[]
  removeLive(sessionId: string): void
} {
  const live = new Map<string, Agent>()
  const handles: FakeHandle[] = []
  const operations: string[] = []
  let nextResumeError = options.resumeError
  let storedBinding = options.bindingStoreBinding === null
    ? undefined
    : options.bindingStoreBinding ?? DEFAULT_BINDING
  const createGate = options.createGate

  const makeHandle = (sessionId: string): FakeHandle => {
    const handle = createFakeHandle(sessionId)
    handle.disposeMock.mockImplementation(async () => {
      live.delete(sessionId)
    })
    live.set(sessionId, handle.agent)
    handles.push(handle)
    return handle
  }

  const agents = {
    create: vi.fn(async ({ sessionId }: { sessionId: string }) => {
      operations.push('agent:create')
      if (createGate === undefined) return makeHandle(sessionId)
      const handle = await createGate.promise
      live.set(sessionId, handle.agent)
      handles.push(handle)
      return handle
    }),
    resume: vi.fn(async ({ resumeSessionId }: { resumeSessionId: string }) => {
      operations.push('agent:resume')
      if (nextResumeError !== undefined) {
        const error = nextResumeError
        nextResumeError = undefined
        throw error
      }
      return makeHandle(resumeSessionId)
    }),
    get: vi.fn((sessionId: string) => live.get(sessionId)),
  }

  const bindingStore = {
    initialize: vi.fn(async () => {}),
    lookup: vi.fn(async () => {
      operations.push('binding:lookup')
      return storedBinding
    }),
    claim: vi.fn(async (
      sessionId: string,
      requestedBinding: AcxTurnBinding,
    ) => {
      operations.push('binding:claim')
      if (storedBinding !== undefined) {
        if (!bindingsEqual(storedBinding, requestedBinding)) {
          throw new SessionBindingStoreMismatchError(sessionId)
        }
        return 'existing' as const
      }
      storedBinding = Object.freeze({ ...requestedBinding })
      return 'created' as const
    }),
  } satisfies SessionBindingStore
  const sessionPersistence = {
    inspect: vi.fn(async () => {
      operations.push('persistence:inspect')
      if (options.inspectError !== undefined) throw options.inspectError
      return undefined as never
    }),
  }
  const sessions = {
    flush: vi.fn<SessionPoolContext['sessions']['flush']>(async () => {
      operations.push('session:flush')
      return true
    }),
  }

  const pool = new SessionPool({
    agents,
    agentDefaultModel: {
      currentSelection: vi.fn(() => ({ provider: 'mock', model: 'mock-model' })),
    },
    sessionPersistence,
    sessions,
  }, '/workspace', {
    bindingStore,
    ...options.cache,
    ...options.setupFactory === undefined ? {} : { setup: options.setupFactory },
  })

  return {
    pool,
    agents,
    bindingStore,
    sessionPersistence,
    sessions,
    operations,
    handles,
    removeLive: sessionId => live.delete(sessionId),
  }
}

describe('SessionPool', () => {
  it('claims a fresh session and creates it without attempting to resume history', async () => {
    const sessionId = '01932f25-0000-7000-8000-000000000000'
    const { pool, agents, bindingStore, sessionPersistence, operations } = createSessionPoolHarness({
      bindingStoreBinding: null,
      inspectError: new SessionPersistenceNotFoundError(SessionId(sessionId)),
    })

    const first = pool.acquire(sessionId, DEFAULT_BINDING)
    const busy = pool.acquire(sessionId, DEFAULT_BINDING)

    expect(first).toBeDefined()
    expect(busy).toBeUndefined()

    const handle = await first!.agent(new AbortController().signal)

    expect(bindingStore.lookup).toHaveBeenCalledWith(sessionId)
    expect(sessionPersistence.inspect).toHaveBeenCalledWith(
      SessionId(sessionId),
      expect.any(AbortSignal),
    )
    expect(bindingStore.claim).toHaveBeenCalledWith(sessionId, DEFAULT_BINDING)
    expect(agents.resume).not.toHaveBeenCalled()
    expect(agents.create).toHaveBeenCalledTimes(1)
    expect(agents.create).toHaveBeenCalledWith({
      sessionId,
      meta: { cwd: '/workspace' },
      agentOptions: { provider: 'mock', model: 'mock-model' },
      signal: expect.any(AbortSignal),
    })
    expect(handle.agent.session.id).toBe(sessionId)
    expect(operations).toEqual([
      'binding:lookup',
      'persistence:inspect',
      'binding:claim',
      'agent:create',
    ])

    first!.release()
  })

  it('fails closed when persisted history has no durable binding sidecar', async () => {
    const sessionId = '01932f25-0000-7000-8000-000000000031'
    const { pool, agents, bindingStore, sessionPersistence } = createSessionPoolHarness({
      bindingStoreBinding: null,
    })

    const lease = pool.acquire(sessionId, DEFAULT_BINDING)!

    await expect(lease.agent(new AbortController().signal)).rejects.toThrowError(
      SessionBindingUnverifiedError,
    )
    expect(bindingStore.lookup).toHaveBeenCalledTimes(2)
    expect(bindingStore.claim).not.toHaveBeenCalled()
    expect(sessionPersistence.inspect).toHaveBeenCalledOnce()
    expect(agents.resume).not.toHaveBeenCalled()
    expect(agents.create).not.toHaveBeenCalled()

    lease.release()
  })

  it('resumes a persisted session without creating a replacement handle', async () => {
    const sessionId = '01932f25-0000-7000-8000-000000000001'
    const { pool, agents } = createSessionPoolHarness()

    const lease = pool.acquire(sessionId, DEFAULT_BINDING)
    const handle = await lease!.agent(new AbortController().signal)

    expect(handle.agent.session.id).toBe(sessionId)
    expect(agents.resume).toHaveBeenCalledTimes(1)
    expect(agents.create).not.toHaveBeenCalled()

    lease!.release()
  })

  it('acquires different sessions independently', async () => {
    const firstId = '01932f25-0000-7000-8000-000000000002'
    const secondId = '01932f25-0000-7000-8000-000000000003'
    const { pool, agents } = createSessionPoolHarness()

    const first = pool.acquire(firstId, DEFAULT_BINDING)
    const second = pool.acquire(secondId, DEFAULT_BINDING)

    expect(first).toBeDefined()
    expect(second).toBeDefined()
    await expect(first!.agent(new AbortController().signal)).resolves.toMatchObject({
      agent: { session: { id: firstId } },
    })
    await expect(second!.agent(new AbortController().signal)).resolves.toMatchObject({
      agent: { session: { id: secondId } },
    })
    expect(agents.resume).toHaveBeenCalledTimes(2)
  })

  it('reuses a cached handle while the registry still owns the same agent', async () => {
    const sessionId = '01932f25-0000-7000-8000-000000000004'
    const { pool, agents } = createSessionPoolHarness()

    const firstLease = pool.acquire(sessionId, DEFAULT_BINDING)!
    const firstHandle = await firstLease.agent(new AbortController().signal)
    firstLease.release()

    const secondLease = pool.acquire(sessionId, binding())!
    const secondHandle = await secondLease.agent(new AbortController().signal)

    expect(secondHandle).toBe(firstHandle)
    expect(agents.resume).toHaveBeenCalledTimes(1)
    expect(agents.create).not.toHaveBeenCalled()

    secondLease.release()
  })

  it('rejects a released lease while a replacement lease owns the cached Agent', async () => {
    const sessionId = '01932f25-0000-7000-8000-000000000020'
    const { pool } = createSessionPoolHarness()
    const signal = new AbortController().signal

    const releasedLease = pool.acquire(sessionId, DEFAULT_BINDING)!
    const expected = await releasedLease.agent(signal)
    releasedLease.release()

    const currentLease = pool.acquire(sessionId, DEFAULT_BINDING)!
    await expect(releasedLease.agent(signal)).rejects.toThrow('no longer active')
    await expect(currentLease.agent(signal)).resolves.toBe(expected)
    currentLease.release()
  })

  it('rejects a different ACX binding before reusing a live session handle', async () => {
    const sessionId = '01932f25-0000-7000-8000-000000000014'
    const { pool, agents } = createSessionPoolHarness()

    const firstLease = pool.acquire(sessionId, DEFAULT_BINDING)!
    await firstLease.agent(new AbortController().signal)
    firstLease.release()

    expect(() => pool.acquire(sessionId, binding({ appId: 'billing-app' })))
      .toThrowError(SessionBindingMismatchError)
    expect(agents.resume).toHaveBeenCalledTimes(1)
  })

  it('rejects a different ACX binding while the original turn is active', () => {
    const sessionId = '01932f25-0000-7000-8000-000000000015'
    const { pool } = createSessionPoolHarness()

    const lease = pool.acquire(sessionId, DEFAULT_BINDING)!

    expect(() => pool.acquire(sessionId, binding({ tenantId: 'tenant-2' })))
      .toThrowError(SessionBindingMismatchError)
    lease.release()
  })

  it('releases an unused binding with its lease', () => {
    const sessionId = '01932f25-0000-7000-8000-000000000016'
    const { pool } = createSessionPoolHarness()

    pool.acquire(sessionId, DEFAULT_BINDING)!.release()

    expect(pool.acquire(sessionId, binding({ appId: 'billing-app' }))).toBeDefined()
  })

  it('rejects a durable binding mismatch after the live handle is lost', async () => {
    const sessionId = '01932f25-0000-7000-8000-000000000017'
    const { pool, agents, bindingStore, removeLive } = createSessionPoolHarness()

    const firstLease = pool.acquire(sessionId, DEFAULT_BINDING)!
    await firstLease.agent(new AbortController().signal)
    firstLease.release()
    removeLive(sessionId)

    const secondLease = pool.acquire(sessionId, binding({ appId: 'billing-app' }))!
    await expect(secondLease.agent(new AbortController().signal)).rejects.toThrowError(
      SessionBindingMismatchError,
    )

    expect(bindingStore.lookup).toHaveBeenCalledTimes(2)
    expect(agents.resume).toHaveBeenCalledTimes(1)
    expect(agents.create).not.toHaveBeenCalled()
    secondLease.release()
  })

  it('disposes every owned handle and rejects later acquisitions', async () => {
    const firstId = '01932f25-0000-7000-8000-000000000005'
    const secondId = '01932f25-0000-7000-8000-000000000006'
    const { pool, handles } = createSessionPoolHarness()

    const first = pool.acquire(firstId, DEFAULT_BINDING)!
    const second = pool.acquire(secondId, DEFAULT_BINDING)!
    await first.agent(new AbortController().signal)
    await second.agent(new AbortController().signal)

    await pool.dispose()

    expect(handles).toHaveLength(2)
    for (const dispose of handles.map(handle => handle.disposeMock)) {
      expect(dispose).toHaveBeenCalledTimes(1)
    }
    expect(pool.acquire('01932f25-0000-7000-8000-000000000099', DEFAULT_BINDING)).toBeUndefined()
  })

  it('stops admissions and maintenance while preserving an existing lease', async () => {
    vi.useFakeTimers()
    const { pool, agents, sessions } = createSessionPoolHarness({
      cache: { idleTimeoutMs: 10, sweepIntervalMs: 10 },
    })
    try {
      const lease = pool.acquire('stopping', DEFAULT_BINDING)!
      const signal = new AbortController().signal
      const handle = await lease.agent(signal) as FakeHandle
      const acquisitionSignal = agents.resume.mock.calls[0]?.[0].signal as AbortSignal

      pool.stopAccepting()

      expect(pool.acquire('new', DEFAULT_BINDING)).toBeUndefined()
      expect(acquisitionSignal.aborted).toBe(false)
      expect(await lease.agent(signal)).toBe(handle)
      lease.release()
      await vi.advanceTimersByTimeAsync(100)
      expect(sessions.flush).not.toHaveBeenCalled()
      expect(handle.disposeMock).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      await pool.dispose()
      vi.useRealTimers()
    }
  })

  it('retains an in-flight creation across stopAccepting until disposal', async () => {
    const sessionId = 'stopping-creation'
    const createGate = deferred<FakeHandle>()
    const { pool, agents, sessions } = createSessionPoolHarness({
      resumeError: new SessionPersistenceNotFoundError(SessionId(sessionId)),
      createGate,
    })
    const lease = pool.acquire(sessionId, DEFAULT_BINDING)!
    const pending = lease.agent(new AbortController().signal)
    await vi.waitFor(() => expect(agents.create).toHaveBeenCalledOnce())
    pool.stopAccepting()
    const handle = createFakeHandle(sessionId)
    createGate.resolve(handle)

    expect(await pending).toBe(handle)
    expect(handle.disposeMock).not.toHaveBeenCalled()
    await pool.dispose()
    expect(sessions.flush).toHaveBeenCalledWith(handle.agent.session)
    expect(handle.disposeMock).toHaveBeenCalledOnce()
  })

  it('shares the disposal barrier and waits for idle persistence before detaching', async () => {
    const { pool, sessions } = createSessionPoolHarness()
    const lease = pool.acquire('idle-disposal', DEFAULT_BINDING)!
    const handle = await lease.agent(new AbortController().signal) as FakeHandle
    lease.release()
    const idle = deferred<void>()
    vi.spyOn(handle.agent, 'whenIdle').mockImplementationOnce(() => idle.promise)
    const flush = deferred<boolean>()
    sessions.flush.mockImplementationOnce(() => flush.promise)

    const disposing = pool.dispose()
    expect(pool.dispose()).toBe(disposing)
    await vi.waitFor(() => expect(handle.agent.whenIdle).toHaveBeenCalledOnce())
    expect(sessions.flush).not.toHaveBeenCalled()
    await expectPending(disposing)
    idle.resolve()
    await vi.waitFor(() => expect(sessions.flush).toHaveBeenCalledOnce())
    expect(handle.agent.cancel).toHaveBeenCalledWith({ kind: 'disposed' })
    expect(handle.agent.whenIdle).toHaveBeenCalledOnce()
    expect(handle.disposeMock).not.toHaveBeenCalled()
    await expectPending(disposing)
    flush.resolve(true)
    await disposing
    expect(handle.disposeMock).toHaveBeenCalledOnce()
  })

  it.each(['unconfirmed', 'rejected'] as const)('keeps a handle attached when its shutdown flush is %s', async (outcome) => {
    const { pool, sessions } = createSessionPoolHarness()
    const lease = pool.acquire('failed-flush', DEFAULT_BINDING)!
    const handle = await lease.agent(new AbortController().signal) as FakeHandle
    if (outcome === 'unconfirmed') sessions.flush.mockResolvedValueOnce(false)
    else sessions.flush.mockRejectedValueOnce(new Error('private persistence details'))

    const disposing = pool.dispose()
    await expect(disposing).rejects.toThrow('session pool shutdown did not dispose all owned Agents')
    expect(pool.dispose()).toBe(disposing)
    expect(handle.disposeMock).not.toHaveBeenCalled()
    expect(pool.acquire('failed-flush', DEFAULT_BINDING)).toBeUndefined()
  })

  it('reports handle disposal failure and keeps the same failed barrier', async () => {
    const { pool } = createSessionPoolHarness()
    const lease = pool.acquire('failed-disposal', DEFAULT_BINDING)!
    const handle = await lease.agent(new AbortController().signal) as FakeHandle
    handle.disposeMock.mockRejectedValueOnce(new Error('private disposal details'))

    const disposing = pool.dispose()
    await expect(disposing).rejects.toThrow('session pool shutdown did not dispose all owned Agents')
    expect(pool.dispose()).toBe(disposing)
    expect(handle.disposeMock).toHaveBeenCalledOnce()
  })

  it('flushes and disposes a handle that resolves after disposal has started', async () => {
    const createGate = deferred<FakeHandle>()
    const sessionId = '01932f25-0000-7000-8000-000000000008'
    const { pool, agents, sessions } = createSessionPoolHarness({
      resumeError: new SessionPersistenceNotFoundError(SessionId(sessionId)),
      createGate,
    })
    const lease = pool.acquire(sessionId, DEFAULT_BINDING)!
    const lateHandle = createFakeHandle(sessionId)
    const flush = deferred<boolean>()
    sessions.flush.mockImplementationOnce(() => flush.promise)

    const pending = lease.agent(new AbortController().signal)
    await vi.waitFor(() => expect(agents.create).toHaveBeenCalledOnce())
    const dispose = pool.dispose()
    createGate.resolve(lateHandle)

    await expect(pending).rejects.toThrow('no longer active')
    await vi.waitFor(() => expect(sessions.flush).toHaveBeenCalledWith(lateHandle.agent.session))
    expect(lateHandle.disposeMock).not.toHaveBeenCalled()
    await expectPending(dispose)
    flush.resolve(true)
    await dispose

    expect(agents.get).not.toHaveBeenCalledWith(SessionId(sessionId))
    expect(lateHandle.disposeMock).toHaveBeenCalledTimes(1)
    expect(pool.acquire(sessionId, DEFAULT_BINDING)).toBeUndefined()
  })

  it('propagates non-not-found resume failures without creating a replacement session', async () => {
    const { pool, agents } = createSessionPoolHarness({
      resumeError: new Error('resume boom'),
    })

    const lease = pool.acquire(
      '01932f25-0000-7000-8000-000000000007',
      DEFAULT_BINDING,
    )!

    await expect(lease.agent(new AbortController().signal)).rejects.toThrow('resume boom')
    expect(agents.resume).toHaveBeenCalledTimes(1)
    expect(agents.create).not.toHaveBeenCalled()

    lease.release()
  })

  it('passes one shared runtime setup to both resume and not-found create paths', async () => {
    const sessionId = '1987654321098765432'
    const setup = vi.fn()
    const setupFactory = vi.fn<SessionSetupFactory>(() => setup)
    const { pool, agents } = createSessionPoolHarness({
      resumeError: new SessionPersistenceNotFoundError(SessionId(sessionId)),
      setupFactory,
    })
    const signal = new AbortController().signal

    const mutableBinding = {
      tenantId: TenantId('tenant-1'),
      appId: AppId('support-app'),
      userId: UserId('user-1'),
      channel: 'web',
    }
    const lease = pool.acquire(sessionId, mutableBinding)!
    mutableBinding.appId = AppId('mutated-after-acquire')
    await lease.agent(signal)

    expect(setupFactory).toHaveBeenCalledWith({
      sessionId,
      signal: expect.any(AbortSignal),
      binding: DEFAULT_BINDING,
    })
    const setupInput = setupFactory.mock.calls[0]?.[0]
    expect(setupInput).toBeDefined()
    expect(setupInput!.signal).not.toBe(signal)
    expect(setupInput!.signal.aborted).toBe(false)
    expect(Object.isFrozen(setupInput!.binding)).toBe(true)
    expect(agents.resume).toHaveBeenCalledWith(expect.objectContaining({ setup }))
    expect(agents.create).toHaveBeenCalledWith(expect.objectContaining({ setup }))
  })

  it('rejects a cached Agent already running work from another producer', async () => {
    const sessionId = '01932f25-0000-7000-8000-000000000018'
    const { pool, agents } = createSessionPoolHarness()
    const signal = new AbortController().signal

    const first = pool.acquire(sessionId, DEFAULT_BINDING)!
    const handle = await first.agent(signal)
    first.release()
    Object.defineProperty(handle.agent, 'status', { configurable: true, value: 'running' })

    const second = pool.acquire(sessionId, DEFAULT_BINDING)!
    await expect(second.agent(signal)).rejects.toThrowError(SessionAgentBusyError)
    expect(agents.resume).toHaveBeenCalledOnce()
    second.release()
  })

  it('rejects a cached idle Agent with parked inbox work', async () => {
    const sessionId = '01932f25-0000-7000-8000-000000000019'
    const { pool } = createSessionPoolHarness()
    const signal = new AbortController().signal

    const first = pool.acquire(sessionId, DEFAULT_BINDING)!
    const handle = await first.agent(signal)
    first.release()
    Object.defineProperty(handle.agent.inbox, 'hasPending', { value: true })

    const second = pool.acquire(sessionId, DEFAULT_BINDING)!
    await expect(second.agent(signal)).rejects.toThrowError(SessionAgentBusyError)
    second.release()
  })

  it('aborts and awaits an in-flight Agent resume during disposal', async () => {
    const sessionId = '01932f25-0000-7000-8000-000000000021'
    const { pool, agents } = createSessionPoolHarness()
    const abortObserved = deferred<void>()
    const finishAfterAbort = deferred<void>()
    let operationSignal: AbortSignal | undefined
    agents.resume.mockImplementationOnce(({ signal }: { signal: AbortSignal }) => {
      operationSignal = signal
      return new Promise<AgentHandle>((_resolve, reject) => {
        const onAbort = () => {
          abortObserved.resolve()
          void finishAfterAbort.promise.then(() => { reject(signal.reason) })
        }
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      })
    })

    const lease = pool.acquire(sessionId, DEFAULT_BINDING)!
    const pending = lease.agent(new AbortController().signal)
    await vi.waitFor(() => expect(agents.resume).toHaveBeenCalledOnce())

    const disposing = pool.dispose()
    await abortObserved.promise

    expect(operationSignal?.aborted).toBe(true)
    await expectPending(disposing)
    finishAfterAbort.resolve()

    await expect(pending).rejects.toThrow('session pool is closed')
    await disposing
  })

  it('flushes and evicts an expired idle Agent, then rechecks the durable binding on resume', async () => {
    vi.useFakeTimers()
    const { pool, agents, bindingStore, sessions } = createSessionPoolHarness({
      cache: { idleTimeoutMs: 100, sweepIntervalMs: 25 },
    })
    try {
      const lease = pool.acquire('idle-expiry', DEFAULT_BINDING)!
      const handle = await lease.agent(new AbortController().signal) as FakeHandle
      lease.release()

      await vi.advanceTimersByTimeAsync(99)
      expect(handle.disposeMock).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(sessions.flush).toHaveBeenCalledWith(handle.agent.session)
      expect(handle.disposeMock).toHaveBeenCalledOnce()

      const next = pool.acquire('idle-expiry', DEFAULT_BINDING)!
      const resumed = await next.agent(new AbortController().signal)
      expect(resumed).not.toBe(handle)
      expect(bindingStore.lookup).toHaveBeenCalledTimes(2)
      expect(agents.resume).toHaveBeenCalledTimes(2)
      next.release()
    } finally {
      await pool.dispose()
      vi.useRealTimers()
    }
  })

  it('starts the idle TTL again after a lease and never evicts its active owner', async () => {
    vi.useFakeTimers()
    const { pool, sessions } = createSessionPoolHarness({
      cache: { idleTimeoutMs: 100, sweepIntervalMs: 25 },
    })
    try {
      const first = pool.acquire('idle-refresh', DEFAULT_BINDING)!
      const handle = await first.agent(new AbortController().signal) as FakeHandle
      first.release()
      await vi.advanceTimersByTimeAsync(75)

      const current = pool.acquire('idle-refresh', DEFAULT_BINDING)!
      await current.agent(new AbortController().signal)
      await vi.advanceTimersByTimeAsync(100)
      expect(sessions.flush).not.toHaveBeenCalled()
      expect(handle.disposeMock).not.toHaveBeenCalled()
      current.release()

      await vi.advanceTimersByTimeAsync(99)
      expect(handle.disposeMock).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(handle.disposeMock).toHaveBeenCalledOnce()
    } finally {
      await pool.dispose()
      vi.useRealTimers()
    }
  })

  it('evicts the least recently released idle handle to meet the cache target', async () => {
    const { pool } = createSessionPoolHarness({ cache: { maxCachedSessions: 2 } })
    try {
      const first = pool.acquire('capacity-first', DEFAULT_BINDING)!
      const firstHandle = await first.agent(new AbortController().signal) as FakeHandle
      first.release()
      const second = pool.acquire('capacity-second', DEFAULT_BINDING)!
      const secondHandle = await second.agent(new AbortController().signal) as FakeHandle
      second.release()

      const refreshed = pool.acquire('capacity-first', DEFAULT_BINDING)!
      await refreshed.agent(new AbortController().signal)
      refreshed.release()
      const third = pool.acquire('capacity-third', DEFAULT_BINDING)!
      const thirdHandle = await third.agent(new AbortController().signal) as FakeHandle
      third.release()

      await vi.waitFor(() => expect(secondHandle.disposeMock).toHaveBeenCalledOnce())
      expect(firstHandle.disposeMock).not.toHaveBeenCalled()
      expect(thirdHandle.disposeMock).not.toHaveBeenCalled()
    } finally {
      await pool.dispose()
    }
  })

  it('allows active handles above capacity and trims only after a lease is released', async () => {
    const { pool, sessions } = createSessionPoolHarness({ cache: { maxCachedSessions: 1 } })
    try {
      const first = pool.acquire('active-first', DEFAULT_BINDING)!
      const firstHandle = await first.agent(new AbortController().signal) as FakeHandle
      const second = pool.acquire('active-second', DEFAULT_BINDING)!
      const secondHandle = await second.agent(new AbortController().signal) as FakeHandle
      expect(sessions.flush).not.toHaveBeenCalled()

      first.release()
      await vi.waitFor(() => expect(firstHandle.disposeMock).toHaveBeenCalledOnce())
      expect(secondHandle.disposeMock).not.toHaveBeenCalled()
      second.release()
    } finally {
      await pool.dispose()
    }
  })

  it('retains unflushed handles after a missing persistence provider or flush failure', async () => {
    vi.useFakeTimers()
    const { pool, sessions } = createSessionPoolHarness({
      cache: { idleTimeoutMs: 10, sweepIntervalMs: 10 },
    })
    try {
      sessions.flush.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('disk full'))
      const lease = pool.acquire('unflushed', DEFAULT_BINDING)!
      const handle = await lease.agent(new AbortController().signal) as FakeHandle
      lease.release()
      await vi.advanceTimersByTimeAsync(20)
      expect(sessions.flush).toHaveBeenCalledTimes(2)
      expect(handle.disposeMock).not.toHaveBeenCalled()

      const next = pool.acquire('unflushed', DEFAULT_BINDING)!
      expect(await next.agent(new AbortController().signal)).toBe(handle)
      next.release()
      await vi.advanceTimersByTimeAsync(10)
      expect(handle.disposeMock).toHaveBeenCalledOnce()
    } finally {
      await pool.dispose()
      vi.useRealTimers()
    }
  })

  it('reserves a handle during eviction and rechecks external work after flushing', async () => {
    vi.useFakeTimers()
    const { pool, sessions } = createSessionPoolHarness({
      cache: { idleTimeoutMs: 10, sweepIntervalMs: 10 },
    })
    try {
      const flush = deferred<boolean>()
      sessions.flush.mockImplementationOnce(() => flush.promise)
      const lease = pool.acquire('flush-race', DEFAULT_BINDING)!
      const handle = await lease.agent(new AbortController().signal) as FakeHandle
      lease.release()
      await vi.advanceTimersByTimeAsync(10)
      expect(pool.acquire('flush-race', DEFAULT_BINDING)).toBeUndefined()

      Object.defineProperty(handle.agent, 'status', { configurable: true, value: 'running' })
      flush.resolve(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(handle.disposeMock).not.toHaveBeenCalled()

      Object.defineProperty(handle.agent, 'status', { configurable: true, value: 'idle' })
      Object.defineProperty(handle.agent.inbox, 'hasPending', { configurable: true, value: true })
      await vi.advanceTimersByTimeAsync(20)
      expect(handle.disposeMock).not.toHaveBeenCalled()
      expect(sessions.flush).toHaveBeenCalledOnce()
    } finally {
      await pool.dispose()
      vi.useRealTimers()
    }
  })

  it('clears maintenance and joins an in-flight flush during pool disposal', async () => {
    vi.useFakeTimers()
    const { pool, sessions } = createSessionPoolHarness({
      cache: { idleTimeoutMs: 10, sweepIntervalMs: 10 },
    })
    const flush = deferred<boolean>()
    try {
      sessions.flush.mockImplementationOnce(() => flush.promise)
      const lease = pool.acquire('dispose-eviction', DEFAULT_BINDING)!
      const handle = await lease.agent(new AbortController().signal) as FakeHandle
      lease.release()
      await vi.advanceTimersByTimeAsync(10)

      const disposing = pool.dispose()
      await expectPending(disposing)
      flush.resolve(true)
      await disposing
      expect(handle.disposeMock).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(100)
      expect(sessions.flush).toHaveBeenCalledTimes(2)
    } finally {
      flush.resolve(true)
      await pool.dispose()
      vi.useRealTimers()
    }
  })

  it.each([
    { maxCachedSessions: 0 },
    { idleTimeoutMs: -1 },
    { sweepIntervalMs: 2_147_483_648 },
  ])('rejects invalid cache controls: %j', (cache) => {
    expect(() => createSessionPoolHarness({ cache })).toThrow(TypeError)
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

async function expectPending(promise: Promise<unknown>): Promise<void> {
  let settled = false
  void promise.finally(() => {
    settled = true
  })
  await Promise.resolve()
  await Promise.resolve()
  expect(settled).toBe(false)
}

function bindingsEqual(left: AcxTurnBinding, right: AcxTurnBinding): boolean {
  return left.tenantId === right.tenantId
    && left.appId === right.appId
    && left.userId === right.userId
    && left.channel === right.channel
}
