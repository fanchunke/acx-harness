import { createHash } from 'node:crypto'
import {
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppId, TenantId, UserId } from '@acx/dsh-agent-runtime'
import {
  FileSessionBindingStore,
  SESSION_BINDING_RECORD_VERSION,
  SessionBindingStoreCorruptError,
  SessionBindingStoreMismatchError,
} from '../src/binding-store.js'
import type { AcxTurnBinding } from '../src/protocol.js'

const SESSION_ID = '01932f25-0000-7000-8000-000000000030'
const DEFAULT_BINDING: AcxTurnBinding = {
  tenantId: TenantId('tenant-1'),
  appId: AppId('support-app'),
  userId: UserId('user-1'),
  channel: 'web',
}

const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(async directory => {
    await rm(directory, { recursive: true, force: true })
  }))
})

describe('FileSessionBindingStore', () => {
  it('requires an absolute storage directory', () => {
    expect(() => new FileSessionBindingStore('relative/bindings'))
      .toThrowError('session binding directory must be an absolute path')
  })

  it('initializes a private directory before any claim', async () => {
    const { directory, store } = await createStore(false)

    await store.initialize()

    const metadata = await stat(directory)
    expect(metadata.isDirectory()).toBe(true)
    expect(metadata.mode & 0o777).toBe(0o700)
  })

  it('returns undefined when a session has no sidecar', async () => {
    const { store } = await createStore()

    await expect(store.lookup(SESSION_ID)).resolves.toBeUndefined()
  })

  it('creates a 0600 record named by the session SHA-256', async () => {
    const { directory, store } = await createStore()

    await expect(store.claim(SESSION_ID, DEFAULT_BINDING)).resolves.toBe('created')

    const expectedName = hashSessionId(SESSION_ID)
    expect(await readdir(directory)).toEqual([expectedName])
    const filePath = join(directory, expectedName)
    expect((await stat(filePath)).mode & 0o777).toBe(0o600)
    await expect(readFile(filePath, 'utf8')).resolves.toBe(`${JSON.stringify({
      version: SESSION_BINDING_RECORD_VERSION,
      sessionId: SESSION_ID,
      tenantId: 'tenant-1',
      appId: 'support-app',
      userId: 'user-1',
      channel: 'web',
    })}\n`)
  })

  it('loads a frozen binding from a valid sidecar', async () => {
    const { store } = await createStore()
    await store.claim(SESSION_ID, DEFAULT_BINDING)

    const loaded = await store.lookup(SESSION_ID)

    expect(loaded).toEqual(DEFAULT_BINDING)
    expect(Object.isFrozen(loaded)).toBe(true)
  })

  it('treats an equal existing binding as an idempotent claim', async () => {
    const { directory, store } = await createStore()
    await store.claim(SESSION_ID, DEFAULT_BINDING)

    await expect(store.claim(SESSION_ID, { ...DEFAULT_BINDING }))
      .resolves.toBe('existing')
    expect(await readdir(directory)).toEqual([hashSessionId(SESSION_ID)])
  })

  it('rejects a different binding without exposing either identity', async () => {
    const { store } = await createStore()
    await store.claim(SESSION_ID, DEFAULT_BINDING)
    const different = binding({ appId: 'private-billing-app' })

    const error = await store.claim(SESSION_ID, different).catch(value => value as unknown)

    expect(error).toBeInstanceOf(SessionBindingStoreMismatchError)
    expect(String(error)).not.toContain('support-app')
    expect(String(error)).not.toContain('private-billing-app')
  })

  it('publishes one complete record under concurrent equal claims', async () => {
    const { directory, store } = await createStore()

    const results = await Promise.all([
      store.claim(SESSION_ID, DEFAULT_BINDING),
      store.claim(SESSION_ID, { ...DEFAULT_BINDING }),
    ])

    expect(results.sort()).toEqual(['created', 'existing'])
    expect(await readdir(directory)).toEqual([hashSessionId(SESSION_ID)])
    await expect(store.lookup(SESSION_ID)).resolves.toEqual(DEFAULT_BINDING)
  })

  it('allows only one identity to win concurrent different claims', async () => {
    const { directory, store } = await createStore()
    const other = binding({ tenantId: 'tenant-2' })

    const results = await Promise.allSettled([
      store.claim(SESSION_ID, DEFAULT_BINDING),
      store.claim(SESSION_ID, other),
    ])

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.find(result => result.status === 'rejected')
    expect(rejected).toMatchObject({
      status: 'rejected',
      reason: expect.any(SessionBindingStoreMismatchError),
    })
    expect(await readdir(directory)).toEqual([hashSessionId(SESSION_ID)])
  })

  it.each([
    ['invalid JSON', '{"tenantId":"do-not-echo"'],
    ['missing field', JSON.stringify({
      version: SESSION_BINDING_RECORD_VERSION,
      sessionId: SESSION_ID,
      tenantId: 'tenant-1',
      appId: 'support-app',
      userId: 'user-1',
    })],
    ['unexpected field', JSON.stringify({
      version: SESSION_BINDING_RECORD_VERSION,
      sessionId: SESSION_ID,
      tenantId: 'tenant-1',
      appId: 'support-app',
      userId: 'user-1',
      channel: 'web',
      secret: 'do-not-echo',
    })],
    ['wrong version', JSON.stringify({
      version: 2,
      sessionId: SESSION_ID,
      tenantId: 'tenant-1',
      appId: 'support-app',
      userId: 'user-1',
      channel: 'web',
    })],
    ['wrong session', JSON.stringify({
      version: SESSION_BINDING_RECORD_VERSION,
      sessionId: 'another-session',
      tenantId: 'tenant-1',
      appId: 'support-app',
      userId: 'user-1',
      channel: 'web',
    })],
    ['invalid identity', JSON.stringify({
      version: SESSION_BINDING_RECORD_VERSION,
      sessionId: SESSION_ID,
      tenantId: 'do not echo',
      appId: 'support-app',
      userId: 'user-1',
      channel: 'web',
    })],
  ])('fails loud for a corrupt sidecar: %s', async (_name, contents) => {
    const { directory, store } = await createStore()
    await writeSidecar(directory, contents)

    const error = await store.lookup(SESSION_ID).catch(value => value as unknown)

    expect(error).toBeInstanceOf(SessionBindingStoreCorruptError)
    expect(String(error)).toBe('SessionBindingStoreCorruptError: stored session binding is invalid')
    expect(String(error)).not.toContain('do-not-echo')
  })

  it('rejects a sidecar whose permissions are broader than 0600', async () => {
    const { directory, store } = await createStore()
    await writeSidecar(directory, validRecord())
    await chmod(join(directory, hashSessionId(SESSION_ID)), 0o644)

    await expect(store.lookup(SESSION_ID)).rejects.toBeInstanceOf(
      SessionBindingStoreCorruptError,
    )
  })
})

async function createStore(initialize = true): Promise<{
  root: string
  directory: string
  store: FileSessionBindingStore
}> {
  const root = await mkdtemp(join(tmpdir(), 'acx-binding-store-'))
  temporaryRoots.push(root)
  const directory = join(root, 'bindings')
  const store = new FileSessionBindingStore(directory)
  if (initialize) await store.initialize()
  return { root, directory, store }
}

async function writeSidecar(directory: string, contents: string): Promise<void> {
  await writeFile(join(directory, hashSessionId(SESSION_ID)), contents, { mode: 0o600 })
}

function validRecord(): string {
  return JSON.stringify({
    version: SESSION_BINDING_RECORD_VERSION,
    sessionId: SESSION_ID,
    tenantId: 'tenant-1',
    appId: 'support-app',
    userId: 'user-1',
    channel: 'web',
  })
}

function hashSessionId(sessionId: string): string {
  return createHash('sha256').update(sessionId, 'utf8').digest('hex')
}

function binding(overrides: {
  tenantId?: string
  appId?: string
  userId?: string
  channel?: string
}): AcxTurnBinding {
  return {
    tenantId: TenantId(overrides.tenantId ?? DEFAULT_BINDING.tenantId),
    appId: AppId(overrides.appId ?? DEFAULT_BINDING.appId),
    userId: UserId(overrides.userId ?? DEFAULT_BINDING.userId),
    channel: overrides.channel ?? DEFAULT_BINDING.channel,
  }
}
