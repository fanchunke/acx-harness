/** Opaque session identifiers accepted from the trusted Go control plane. */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

/**
 * Request identifier pattern from the approved wire spec.
 */
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/

/**
 * Maximum message length in Unicode scalar values.
 */
export const DEFAULT_MAX_MESSAGE_SCALARS = 32768

/**
 * Parsed HTTP turn request payload.
 */
export interface TurnRequest {
  readonly requestId: string
  readonly sessionId: string
  readonly message: string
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
  rejectUnexpectedKeys(object, ['requestId', 'sessionId', 'message'])

  const requestId = requireRequestId(object.requestId)
  const sessionId = requireSessionId(object.sessionId)
  const message = requireMessage(
    object.message,
    options.maxMessageScalars ?? DEFAULT_MAX_MESSAGE_SCALARS,
  )

  return {
    requestId,
    sessionId,
    message,
  }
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
