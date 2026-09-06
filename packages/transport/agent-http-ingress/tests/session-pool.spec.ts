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
}

interface FakeHandle extends AgentHandle {
  readonly disposeMock: ReturnType<typeof vi.fn<() => Promise<void>>>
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
    const agent = {
      session: { id: sessionId },
      status: 'idle',
      inbox: { hasPending: false },
    } as Agent
    const disposeMock = vi.fn(async () => {
      live.delete(sessionId)
    })
    const handle = { agent, dispose: disposeMock, disposeMock } as FakeHandle
    live.set(sessionId, agent)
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

  const pool = new SessionPool({
    agents,
    agentDefaultModel: {
      currentSelection: vi.fn(() => ({ provider: 'mock', model: 'mock-model' })),
    },
    sessionPersistence,
  }, '/workspace', {
    bindingStore,
    ...options.setupFactory === undefined ? {} : { setup: options.setupFactory },
  })

  return {
    pool,
    agents,
    bindingStore,
    sessionPersistence,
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

  it('does not recache a handle that resolves after disposal has started', async () => {
    const createGate = deferred<FakeHandle>()
    const sessionId = '01932f25-0000-7000-8000-000000000008'
    const { pool, agents } = createSessionPoolHarness({
      resumeError: new SessionPersistenceNotFoundError(SessionId(sessionId)),
      createGate,
    })
    const lease = pool.acquire(sessionId, DEFAULT_BINDING)!
    const lateHandle = {
      agent: { session: { id: sessionId } } as Agent,
      dispose: vi.fn(async () => {}),
      disposeMock: vi.fn(async () => {}),
    } as FakeHandle
    lateHandle.dispose = lateHandle.disposeMock

    const pending = lease.agent(new AbortController().signal)
    await vi.waitFor(() => expect(agents.create).toHaveBeenCalledOnce())
    const dispose = pool.dispose()
    createGate.resolve(lateHandle)

    await expect(pending).rejects.toThrow('no longer active')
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
