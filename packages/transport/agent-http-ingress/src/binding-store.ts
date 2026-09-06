/** Durable ACX identity claims associated with DSH session identifiers. */

import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  unlink,
} from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import {
  AppId,
  TenantId,
  UserId,
} from '@acx/dsh-agent-runtime'
import {
  ACX_BINDING_ID_PATTERN,
  ACX_CHANNEL_PATTERN,
  isValidSessionId,
  type AcxTurnBinding,
} from './protocol.js'

/** Current on-disk session-binding record version. */
export const SESSION_BINDING_RECORD_VERSION = 1

const DIRECTORY_MODE = 0o700
const FILE_MODE = 0o600
const MAX_RECORD_BYTES = 2_048

/** Result of atomically claiming one session binding. */
export type SessionBindingClaimResult = 'created' | 'existing'

/** Persistence API consumed by the HTTP session pool. */
export interface SessionBindingStore {
  /**
   * Create and validate the private storage directory before the server becomes ready.
   * @returns A promise that resolves when the store is ready.
   */
  initialize(): Promise<void>

  /**
   * Read the durable ACX identity for a session.
   * @param sessionId - DSH session identifier whose identity should be loaded.
   * @returns The frozen binding, or `undefined` when no sidecar exists.
   */
  lookup(sessionId: string): Promise<AcxTurnBinding | undefined>

  /**
   * Atomically create or verify a durable session identity.
   * @param sessionId - DSH session identifier to claim.
   * @param binding - Immutable ACX identity assigned to the session.
   * @returns Whether this call created the claim or matched an existing claim.
   */
  claim(
    sessionId: string,
    binding: AcxTurnBinding,
  ): Promise<SessionBindingClaimResult>
}

/** Raised when a durable session identity differs from a requested identity. */
export class SessionBindingStoreMismatchError extends Error {
  /** Session whose durable identity did not match. */
  public readonly sessionId: string

  /**
   * @param sessionId - Session with an existing different identity.
   */
  public constructor(sessionId: string) {
    super('stored session binding does not match the requested ACX identity')
    this.name = 'SessionBindingStoreMismatchError'
    this.sessionId = sessionId
  }
}

/** Raised when a sidecar is malformed or violates its storage invariants. */
export class SessionBindingStoreCorruptError extends Error {
  /** Session whose sidecar could not be trusted. */
  public readonly sessionId: string

  /**
   * @param sessionId - Session with an invalid sidecar.
   */
  public constructor(sessionId: string) {
    super('stored session binding is invalid')
    this.name = 'SessionBindingStoreCorruptError'
    this.sessionId = sessionId
  }
}

interface SessionBindingRecord {
  readonly version: typeof SESSION_BINDING_RECORD_VERSION
  readonly sessionId: string
  readonly tenantId: string
  readonly appId: string
  readonly userId: string
  readonly channel: string
}

/** Filesystem-backed session binding sidecars with exclusive atomic publication. */
export class FileSessionBindingStore implements SessionBindingStore {
  private initialization: Promise<void> | undefined

  /**
   * @param directory - Absolute private directory containing the binding sidecars.
   */
  public constructor(private readonly directory: string) {
    if (!isAbsolute(directory)) {
      throw new TypeError('session binding directory must be an absolute path')
    }
  }

  /** @inheritdoc */
  public initialize(): Promise<void> {
    if (this.initialization !== undefined) return this.initialization

    const initialization = this.prepareDirectory()
    this.initialization = initialization
    void initialization.catch(() => {
      if (this.initialization === initialization) this.initialization = undefined
    })
    return initialization
  }

  /** @inheritdoc */
  public async lookup(sessionId: string): Promise<AcxTurnBinding | undefined> {
    assertSessionId(sessionId)
    await this.initialize()
    return this.readBinding(sessionId)
  }

  /** @inheritdoc */
  public async claim(
    sessionId: string,
    binding: AcxTurnBinding,
  ): Promise<SessionBindingClaimResult> {
    assertSessionId(sessionId)
    assertBinding(binding)
    await this.initialize()

    const existing = await this.readBinding(sessionId)
    if (existing !== undefined) {
      assertMatchingBinding(sessionId, existing, binding)
      return 'existing'
    }

    const fileName = sessionBindingFileName(sessionId)
    const destination = join(this.directory, fileName)
    const temporary = join(
      this.directory,
      `.${fileName}.${process.pid}.${randomUUID()}.tmp`,
    )
    const record = encodeRecord(sessionId, binding)

    try {
      const handle = await open(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        FILE_MODE,
      )
      try {
        await handle.chmod(FILE_MODE)
        await handle.writeFile(record, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }

      try {
        await link(temporary, destination)
        return 'created'
      } catch (error: unknown) {
        if (!isNodeError(error, 'EEXIST')) throw error

        const concurrentlyCreated = await this.readBinding(sessionId)
        if (concurrentlyCreated === undefined) {
          throw new SessionBindingStoreCorruptError(sessionId)
        }
        assertMatchingBinding(sessionId, concurrentlyCreated, binding)
        return 'existing'
      }
    } finally {
      await removeTemporaryFile(temporary)
    }
  }

  private async prepareDirectory(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: DIRECTORY_MODE })
    const beforeChmod = await lstat(this.directory)
    if (!beforeChmod.isDirectory() || beforeChmod.isSymbolicLink()) {
      throw new Error('session binding path must be a directory')
    }

    await chmod(this.directory, DIRECTORY_MODE)
    const prepared = await lstat(this.directory)
    if (!prepared.isDirectory() || (prepared.mode & 0o777) !== DIRECTORY_MODE) {
      throw new Error('session binding directory permissions are invalid')
    }
  }

  private async readBinding(sessionId: string): Promise<AcxTurnBinding | undefined> {
    const filePath = join(this.directory, sessionBindingFileName(sessionId))
    let handle
    try {
      handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
    } catch (error: unknown) {
      if (isNodeError(error, 'ENOENT')) return undefined
      throw error
    }

    try {
      const metadata = await handle.stat()
      if (
        !metadata.isFile()
        || (metadata.mode & 0o777) !== FILE_MODE
        || metadata.size < 1
        || metadata.size > MAX_RECORD_BYTES
      ) {
        throw new SessionBindingStoreCorruptError(sessionId)
      }

      const contents = await handle.readFile('utf8')
      if (Buffer.byteLength(contents, 'utf8') !== metadata.size) {
        throw new SessionBindingStoreCorruptError(sessionId)
      }
      return parseRecord(contents, sessionId)
    } finally {
      await handle.close()
    }
  }
}

function encodeRecord(sessionId: string, binding: AcxTurnBinding): string {
  const record: SessionBindingRecord = {
    version: SESSION_BINDING_RECORD_VERSION,
    sessionId,
    tenantId: binding.tenantId,
    appId: binding.appId,
    userId: binding.userId,
    channel: binding.channel,
  }
  return `${JSON.stringify(record)}\n`
}

function parseRecord(contents: string, sessionId: string): AcxTurnBinding {
  let parsed: unknown
  try {
    parsed = JSON.parse(contents) as unknown
  } catch {
    throw new SessionBindingStoreCorruptError(sessionId)
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SessionBindingStoreCorruptError(sessionId)
  }
  const record = parsed as Record<string, unknown>
  const expectedKeys = ['version', 'sessionId', 'tenantId', 'appId', 'userId', 'channel']
  const actualKeys = Object.keys(record)
  if (
    actualKeys.length !== expectedKeys.length
    || expectedKeys.some(key => !Object.hasOwn(record, key))
    || record.version !== SESSION_BINDING_RECORD_VERSION
    || record.sessionId !== sessionId
    || typeof record.tenantId !== 'string'
    || !ACX_BINDING_ID_PATTERN.test(record.tenantId)
    || typeof record.appId !== 'string'
    || !ACX_BINDING_ID_PATTERN.test(record.appId)
    || typeof record.userId !== 'string'
    || !ACX_BINDING_ID_PATTERN.test(record.userId)
    || typeof record.channel !== 'string'
    || !ACX_CHANNEL_PATTERN.test(record.channel)
  ) {
    throw new SessionBindingStoreCorruptError(sessionId)
  }

  return Object.freeze({
    tenantId: TenantId(record.tenantId),
    appId: AppId(record.appId),
    userId: UserId(record.userId),
    channel: record.channel,
  })
}

function assertSessionId(sessionId: string): void {
  if (!isValidSessionId(sessionId)) {
    throw new TypeError('session identifier is invalid')
  }
}

function assertBinding(binding: AcxTurnBinding): void {
  if (
    !ACX_BINDING_ID_PATTERN.test(binding.tenantId)
    || !ACX_BINDING_ID_PATTERN.test(binding.appId)
    || !ACX_BINDING_ID_PATTERN.test(binding.userId)
    || !ACX_CHANNEL_PATTERN.test(binding.channel)
  ) {
    throw new TypeError('session binding is invalid')
  }
}

function assertMatchingBinding(
  sessionId: string,
  existing: AcxTurnBinding,
  requested: AcxTurnBinding,
): void {
  if (
    existing.tenantId !== requested.tenantId
    || existing.appId !== requested.appId
    || existing.userId !== requested.userId
    || existing.channel !== requested.channel
  ) {
    throw new SessionBindingStoreMismatchError(sessionId)
  }
}

function sessionBindingFileName(sessionId: string): string {
  return createHash('sha256').update(sessionId, 'utf8').digest('hex')
}

async function removeTemporaryFile(filePath: string): Promise<void> {
  try {
    await unlink(filePath)
  } catch (error: unknown) {
    if (!isNodeError(error, 'ENOENT')) throw error
  }
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error
    && 'code' in error
    && error.code === code
}
