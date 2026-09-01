import { describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { SessionPool, type SessionSetupFactory } from '../src/session-pool.js'

interface SessionPoolHarnessOptions {
  resumeError?: Error
  createGate?: Deferred<FakeHandle>
  setupFactory?: SessionSetupFactory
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
  handles: FakeHandle[]
} {
  const live = new Map<string, Agent>()
  const handles: FakeHandle[] = []
  let nextResumeError = options.resumeError
  const createGate = options.createGate

  const makeHandle = (sessionId: string): FakeHandle => {
    const agent = { session: { id: sessionId } } as Agent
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
      if (createGate === undefined) return makeHandle(sessionId)
      const handle = await createGate.promise
      live.set(sessionId, handle.agent)
      handles.push(handle)
      return handle
    }),
    resume: vi.fn(async ({ resumeSessionId }: { resumeSessionId: string }) => {
      if (nextResumeError !== undefined) {
        const error = nextResumeError
        nextResumeError = undefined
        throw error
      }
      return makeHandle(resumeSessionId)
    }),
    get: vi.fn((sessionId: string) => live.get(sessionId)),
  }

  const pool = new SessionPool({
    agents,
    agentDefaultModel: {
      currentSelection: vi.fn(() => ({ provider: 'mock', model: 'mock-model' })),
    },
  }, '/workspace', options.setupFactory === undefined ? {} : { setup: options.setupFactory })

  return { pool, agents, handles }
}

describe('SessionPool', () => {
  it('attempts resume first and creates when persistence has no stored session', async () => {
    const sessionId = '01932f25-0000-7000-8000-000000000000'
    const { pool, agents } = createSessionPoolHarness({
      resumeError: new SessionPersistenceNotFoundError(SessionId(sessionId)),
    })

    const first = pool.acquire(sessionId)
    const busy = pool.acquire(sessionId)

    expect(first).toBeDefined()
    expect(busy).toBeUndefined()

    const handle = await first!.agent(new AbortController().signal)

    expect(agents.resume).toHaveBeenCalledTimes(1)
    expect(agents.resume).toHaveBeenCalledWith({
      resumeSessionId: sessionId,
      agentOptions: { provider: 'mock', model: 'mock-model' },
      signal: expect.any(AbortSignal),
    })
    expect(agents.create).toHaveBeenCalledTimes(1)
    expect(agents.create).toHaveBeenCalledWith({
      sessionId,
      meta: { cwd: '/workspace' },
      agentOptions: { provider: 'mock', model: 'mock-model' },
      signal: expect.any(AbortSignal),
    })
    expect(handle.agent.session.id).toBe(sessionId)

    first!.release()
  })

  it('resumes a persisted session without creating a replacement handle', async () => {
    const sessionId = '01932f25-0000-7000-8000-000000000001'
    const { pool, agents } = createSessionPoolHarness()

    const lease = pool.acquire(sessionId)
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

    const first = pool.acquire(firstId)
    const second = pool.acquire(secondId)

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

    const firstLease = pool.acquire(sessionId)!
    const firstHandle = await firstLease.agent(new AbortController().signal)
    firstLease.release()

    const secondLease = pool.acquire(sessionId)!
    const secondHandle = await secondLease.agent(new AbortController().signal)

    expect(secondHandle).toBe(firstHandle)
    expect(agents.resume).toHaveBeenCalledTimes(1)
    expect(agents.create).not.toHaveBeenCalled()

    secondLease.release()
  })

  it('disposes every owned handle and rejects later acquisitions', async () => {
    const firstId = '01932f25-0000-7000-8000-000000000005'
    const secondId = '01932f25-0000-7000-8000-000000000006'
    const { pool, handles } = createSessionPoolHarness()

    const first = pool.acquire(firstId)!
    const second = pool.acquire(secondId)!
    await first.agent(new AbortController().signal)
    await second.agent(new AbortController().signal)

    await pool.dispose()

    expect(handles).toHaveLength(2)
    for (const dispose of handles.map(handle => handle.disposeMock)) {
      expect(dispose).toHaveBeenCalledTimes(1)
    }
    expect(pool.acquire('01932f25-0000-7000-8000-000000000099')).toBeUndefined()
  })

  it('does not recache a handle that resolves after disposal has started', async () => {
    const createGate = deferred<FakeHandle>()
    const sessionId = '01932f25-0000-7000-8000-000000000008'
    const { pool, agents } = createSessionPoolHarness({
      resumeError: new SessionPersistenceNotFoundError(SessionId(sessionId)),
      createGate,
    })
    const lease = pool.acquire(sessionId)!
    const lateHandle = {
      agent: { session: { id: sessionId } } as Agent,
      dispose: vi.fn(async () => {}),
      disposeMock: vi.fn(async () => {}),
    } as FakeHandle
    lateHandle.dispose = lateHandle.disposeMock

    const pending = lease.agent(new AbortController().signal)
    await Promise.resolve()
    const dispose = pool.dispose()
    createGate.resolve(lateHandle)

    await expect(pending).resolves.toBe(lateHandle)
    await dispose

    expect(agents.get).not.toHaveBeenCalledWith(SessionId(sessionId))
    expect(lateHandle.disposeMock).toHaveBeenCalledTimes(1)
    expect(pool.acquire(sessionId)).toBeUndefined()
  })

  it('propagates non-not-found resume failures without creating a replacement session', async () => {
    const { pool, agents } = createSessionPoolHarness({
      resumeError: new Error('resume boom'),
    })

    const lease = pool.acquire('01932f25-0000-7000-8000-000000000007')!

    await expect(lease.agent(new AbortController().signal)).rejects.toThrow('resume boom')
    expect(agents.resume).toHaveBeenCalledTimes(1)
    expect(agents.create).not.toHaveBeenCalled()

    lease.release()
  })

  it('passes one shared runtime setup to both resume and not-found create paths', async () => {
    const sessionId = '1987654321098765432'
    const setup = vi.fn()
    const setupFactory = vi.fn(() => setup)
    const { pool, agents } = createSessionPoolHarness({
      resumeError: new SessionPersistenceNotFoundError(SessionId(sessionId)),
      setupFactory,
    })
    const signal = new AbortController().signal

    await pool.acquire(sessionId)!.agent(signal)

    expect(setupFactory).toHaveBeenCalledWith({ sessionId, signal })
    expect(agents.resume).toHaveBeenCalledWith(expect.objectContaining({ setup }))
    expect(agents.create).toHaveBeenCalledWith(expect.objectContaining({ setup }))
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
