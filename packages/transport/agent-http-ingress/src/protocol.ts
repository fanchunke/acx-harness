import { Buffer } from 'node:buffer'
import {
  AppId,
  TenantId,
  UserId,
  type AcxAppBinding,
} from '@acx/dsh-agent-runtime'

/** Opaque session identifiers accepted from the trusted Go control plane. */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

/**
 * Request identifier pattern from the approved wire spec.
 */
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/

/** Opaque ACX tenant, application, and user identifiers accepted on the wire. */
export const ACX_BINDING_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

/** Bounded channel identifiers used to select channel-specific configuration. */
export const ACX_CHANNEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,31}$/

/**
 * Maximum message length in Unicode scalar values.
 */
export const DEFAULT_MAX_MESSAGE_SCALARS = 32768

/** Maximum number of entries accepted in one turn's ephemeral metadata map. */
export const MAX_TURN_METADATA_ENTRIES = 64

/** Maximum UTF-8 byte length of one turn metadata key. */
export const MAX_TURN_METADATA_KEY_BYTES = 128

/** Maximum UTF-8 byte length of one turn metadata value. */
export const MAX_TURN_METADATA_VALUE_BYTES = 4096

const CONTROL_CHARACTER_PATTERN = /\p{Cc}/u

/** ACX application identity validated and frozen for one session activation. */
export type AcxTurnBinding = AcxAppBinding

/** Frozen, ephemeral caller context accepted for one turn. */
export type AcxTurnMetadata = Readonly<Record<string, string>>

/**
 * Parsed HTTP turn request payload.
 */
export interface TurnRequest extends AcxTurnBinding {
  readonly requestId: string
  readonly sessionId: string
  readonly message: string
  /** Ephemeral caller context available only while this turn is active. */
  readonly metadata: AcxTurnMetadata
}

/**
 * Parse-time options for request validation.
 */
export interface ParseTurnRequestOptions {
  readonly maxMessageScalars?: number
}

/**
 * Raised when a request body does not satisfy the protocol contract.
 */
export class ProtocolValidationError extends Error {
  /**
   * @param message Human-readable validation failure.
   */
  public constructor(message: string) {
    super(message)
    this.name = 'ProtocolValidationError'
  }
}

/**
 * Return true when the value is a bounded opaque session identifier.
 * @param value - Candidate identifier.
 * @returns Whether the identifier is safe for runtime lookup and logging.
 */
export function isValidSessionId(value: string): boolean {
  return SESSION_ID_PATTERN.test(value)
}

/**
 * Count Unicode scalar values in a string while rejecting lone surrogates.
 *
 * @param value Message text to inspect.
 * @returns Number of Unicode scalar values in the string.
 * @throws {ProtocolValidationError} When the string contains an unmatched surrogate.
 */
export function countUnicodeScalars(value: string): number {
  let scalarCount = 0

  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index)

    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const nextIndex = index + 1
      if (nextIndex >= value.length) {
        throw new ProtocolValidationError(
          `message contains a lone high surrogate at index ${index}`,
        )
      }

      const lowSurrogate = value.charCodeAt(nextIndex)
      if (lowSurrogate < 0xdc00 || lowSurrogate > 0xdfff) {
        throw new ProtocolValidationError(
          `message contains a lone high surrogate at index ${index}`,
        )
      }

      scalarCount += 1
      index += 1
      continue
    }

    if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      throw new ProtocolValidationError(
        `message contains a lone low surrogate at index ${index}`,
      )
    }

    scalarCount += 1
  }

  return scalarCount
}

/**
 * Parse and validate an incoming turn request payload.
 *
 * @param input Parsed JSON payload from the caller.
 * @param options Optional validation constraints.
 * @returns Strictly validated request payload.
 * @throws {ProtocolValidationError} When the payload violates the protocol contract.
 */
export function parseTurnRequest(
  input: unknown,
  options: ParseTurnRequestOptions = {},
): TurnRequest {
  const object = asStrictObject(input)
  rejectUnexpectedKeys(object, [
    'requestId',
    'sessionId',
    'tenantId',
    'appId',
    'userId',
    'channel',
    'message',
    'metadata',
  ])

  const requestId = requireRequestId(object.requestId)
  const sessionId = requireSessionId(object.sessionId)
  const tenantId = TenantId(requireBindingId('tenantId', object.tenantId))
  const appId = AppId(requireBindingId('appId', object.appId))
  const userId = UserId(requireBindingId('userId', object.userId))
  const channel = requireChannel(object.channel)
  const message = requireMessage(
    object.message,
    options.maxMessageScalars ?? DEFAULT_MAX_MESSAGE_SCALARS,
  )
  const metadata = requireMetadata(object.metadata)

  return {
    requestId,
    sessionId,
    tenantId,
    appId,
    userId,
    channel,
    message,
    metadata,
  }
}

function requireMetadata(value: unknown): AcxTurnMetadata {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ProtocolValidationError('field "metadata" must be a JSON object')
  }

  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > MAX_TURN_METADATA_ENTRIES) {
    throw new ProtocolValidationError(
      `field "metadata" exceeds ${MAX_TURN_METADATA_ENTRIES} entries`,
    )
  }

  const metadata: Record<string, string> = {}
  for (const [key, entry] of entries) {
    if (key.length === 0) {
      throw new ProtocolValidationError('field "metadata" keys must not be empty')
    }
    if (CONTROL_CHARACTER_PATTERN.test(key)) {
      throw new ProtocolValidationError('field "metadata" keys must not contain control characters')
    }
    if (Buffer.byteLength(key, 'utf8') > MAX_TURN_METADATA_KEY_BYTES) {
      throw new ProtocolValidationError(
        `field "metadata" key exceeds ${MAX_TURN_METADATA_KEY_BYTES} UTF-8 bytes`,
      )
    }
    if (typeof entry !== 'string') {
      throw new ProtocolValidationError(`field "metadata.${key}" must be a string`)
    }
    if (Buffer.byteLength(entry, 'utf8') > MAX_TURN_METADATA_VALUE_BYTES) {
      throw new ProtocolValidationError(
        `field "metadata.${key}" exceeds ${MAX_TURN_METADATA_VALUE_BYTES} UTF-8 bytes`,
      )
    }
    Object.defineProperty(metadata, key, {
      configurable: false,
      enumerable: true,
      value: entry,
      writable: false,
    })
  }
  return Object.freeze(metadata)
}

function asStrictObject(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ProtocolValidationError('request body must be a JSON object')
  }

  return input as Record<string, unknown>
}

function rejectUnexpectedKeys(
  object: Record<string, unknown>,
  expectedKeys: readonly string[],
): void {
  for (const expectedKey of expectedKeys) {
    if (!(expectedKey in object)) {
      throw new ProtocolValidationError(`missing required field "${expectedKey}"`)
    }
  }

  for (const actualKey of Object.keys(object)) {
    if (!expectedKeys.includes(actualKey)) {
      throw new ProtocolValidationError(`unexpected field "${actualKey}"`)
    }
  }
}

function requireRequestId(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ProtocolValidationError('field "requestId" must be a string')
  }

  if (!REQUEST_ID_PATTERN.test(value)) {
    throw new ProtocolValidationError(
      'field "requestId" must match /^[A-Za-z0-9._:-]{1,128}$/',
    )
  }

  return value
}

function requireSessionId(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ProtocolValidationError('field "sessionId" must be a string')
  }

  if (!isValidSessionId(value)) {
    throw new ProtocolValidationError(
      'field "sessionId" must contain 1-128 ASCII letters, digits, dots, underscores, colons, or hyphens and start with a letter or digit',
    )
  }

  return value
}

function requireBindingId(
  field: 'tenantId' | 'appId' | 'userId',
  value: unknown,
): string {
  if (typeof value !== 'string') {
    throw new ProtocolValidationError(`field "${field}" must be a string`)
  }

  if (!ACX_BINDING_ID_PATTERN.test(value)) {
    throw new ProtocolValidationError(
      `field "${field}" must contain 1-128 ASCII letters, digits, dots, underscores, colons, or hyphens and start with a letter or digit`,
    )
  }

  return value
}

function requireChannel(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ProtocolValidationError('field "channel" must be a string')
  }

  if (!ACX_CHANNEL_PATTERN.test(value)) {
    throw new ProtocolValidationError(
      'field "channel" must contain 1-32 ASCII letters, digits, dots, underscores, colons, or hyphens and start with a letter or digit',
    )
  }

  return value
}

function requireMessage(value: unknown, maxMessageScalars: number): string {
  if (typeof value !== 'string') {
    throw new ProtocolValidationError('field "message" must be a string')
  }

  const scalarCount = countUnicodeScalars(value)
  if (scalarCount < 1) {
    throw new ProtocolValidationError(
      'field "message" must contain at least 1 Unicode scalar value',
    )
  }

  if (scalarCount > maxMessageScalars) {
    throw new ProtocolValidationError(
      `field "message" exceeds ${maxMessageScalars} Unicode scalar values`,
    )
  }

  return value
}
