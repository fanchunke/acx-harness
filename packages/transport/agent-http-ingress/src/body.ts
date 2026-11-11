import { Buffer } from 'node:buffer'
import { TextDecoder } from 'node:util'

import type { HeaderBag } from './auth.js'

/** Default absolute deadline for receiving one JSON request body. */
export const DEFAULT_BODY_READ_TIMEOUT_MS = 10_000

/**
 * Request shape required for body parsing.
 */
export interface JsonBodyRequest extends AsyncIterable<Uint8Array | ArrayBuffer | string> {
  readonly headers: HeaderBag
}

/**
 * Body reader options.
 */
export interface ReadJsonBodyOptions {
  readonly maxBytes: number
  /** Total read time, not a per-chunk idle timeout. */
  readonly timeoutMs?: number
  /** Connection cancellation; timeout remains a distinct HTTP error. */
  readonly signal?: AbortSignal
}

/**
 * Raised when the HTTP request body cannot be accepted.
 */
export class JsonBodyError extends Error {
  /**
   * HTTP status the caller should emit.
   */
  public readonly status: number

  /**
   * Stable machine-readable failure code.
   */
  public readonly code: string

  /**
   * @param status HTTP status code.
   * @param code Stable machine-readable failure code.
   * @param message Human-readable failure detail.
   */
  public constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'JsonBodyError'
    this.status = status
    this.code = code
  }
}

/**
 * Read, validate, decode, and parse a JSON request body.
 *
 * @param request Request with headers and async body chunks.
 * @param options Body parsing limits.
 * @returns Parsed JSON value.
 * @throws {JsonBodyError} When headers, bytes, UTF-8, or JSON are invalid.
 */
export async function readJsonRequestBody(
  request: JsonBodyRequest,
  options: ReadJsonBodyOptions,
): Promise<unknown> {
  const maxBytes = requirePositiveSafeInteger(options.maxBytes, 'maxBytes')
  const timeoutMs = requirePositiveSafeInteger(
    options.timeoutMs ?? DEFAULT_BODY_READ_TIMEOUT_MS,
    'timeoutMs',
  )
  if (timeoutMs > 2_147_483_647) throw new RangeError('timeoutMs must be a timer-safe integer')
  options.signal?.throwIfAborted()
  assertJsonContentType(request.headers)

  const announcedLength = parseContentLengthHeader(request.headers)
  if (announcedLength !== undefined && announcedLength > maxBytes) {
    throw new JsonBodyError(
      413,
      'content_length_too_large',
      `content-length exceeds ${maxBytes} bytes`,
    )
  }

  const chunks: Buffer[] = []
  let totalBytes = 0
  let iterator: AsyncIterator<Uint8Array | ArrayBuffer | string> | undefined
  let finished = false
  const deadline = performance.now() + timeoutMs
  const timeoutError = new JsonBodyError(408, 'body_timeout', 'request body read deadline exceeded')
  const interrupted = Promise.withResolvers<never>()
  // Cleanup must also be safe if cancellation happens while creating the iterator.
  void interrupted.promise.catch(() => {})
  const onAbort = () => interrupted.reject(options.signal?.reason)
  const timer = setTimeout(() => interrupted.reject(timeoutError), timeoutMs)
  options.signal?.addEventListener('abort', onAbort, { once: true })

  try {
    options.signal?.throwIfAborted()
    iterator = request[Symbol.asyncIterator]()
    while (true) {
      options.signal?.throwIfAborted()
      if (performance.now() >= deadline) throw timeoutError
      const next = await Promise.race([iterator.next(), interrupted.promise])
      options.signal?.throwIfAborted()
      if (performance.now() >= deadline) throw timeoutError
      if (next.done) {
        finished = true
        break
      }
      const bufferChunk = normalizeChunk(next.value)
      totalBytes += bufferChunk.byteLength

      if (totalBytes > maxBytes) {
        throw new JsonBodyError(
          413,
          'body_too_large',
          `request body exceeds ${maxBytes} bytes`,
        )
      }

      chunks.push(bufferChunk)
    }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
    if (!finished && iterator?.return !== undefined) {
      // A pending next()/return() may never settle. Stop requesting chunks now;
      // the HTTP owner closes incomplete requests after writing its error.
      try {
        void Promise.resolve(iterator.return()).catch(() => {})
      } catch {
        // Preserve the original read failure if iterator cleanup throws.
      }
    }
  }

  const bodyBuffer = Buffer.concat(chunks)
  const decoder = new TextDecoder('utf-8', { fatal: true })

  let bodyText: string
  try {
    bodyText = decoder.decode(bodyBuffer)
  } catch {
    throw new JsonBodyError(400, 'invalid_utf8', 'request body is not valid UTF-8')
  }

  try {
    return JSON.parse(bodyText)
  } catch {
    throw new JsonBodyError(400, 'invalid_json', 'request body is not valid JSON')
  }
}

function requirePositiveSafeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive safe integer`)
  }

  return value
}

function assertJsonContentType(headers: HeaderBag): void {
  const contentType = getHeader(headers, 'content-type')
  if (contentType === undefined) {
    throw new JsonBodyError(415, 'missing_content_type', 'content-type must be application/json')
  }

  const [mimeTypePart, ...parameterParts] = contentType.split(';')
  const mimeType = mimeTypePart?.trim().toLowerCase()
  if (mimeType !== 'application/json') {
    throw new JsonBodyError(415, 'unsupported_content_type', 'content-type must be application/json')
  }

  let charsetSeen = false
  for (const parameterPart of parameterParts) {
    const parameter = parameterPart.trim()
    if (parameter === '') {
      throw unsupportedContentType()
    }

    const separatorIndex = parameter.indexOf('=')
    if (separatorIndex === -1) {
      throw unsupportedContentType()
    }

    const parameterName = parameter.slice(0, separatorIndex).trim().toLowerCase()
    let parameterValue = parameter.slice(separatorIndex + 1).trim()
    if (
      parameterValue.length >= 2 &&
      parameterValue.startsWith('"') &&
      parameterValue.endsWith('"')
    ) {
      parameterValue = parameterValue.slice(1, -1)
    }

    if (parameterName !== 'charset' || charsetSeen) {
      throw unsupportedContentType()
    }
    charsetSeen = true

    if (parameterValue.toLowerCase() !== 'utf-8') {
      throw new JsonBodyError(
        415,
        'unsupported_charset',
        'content-type charset must be utf-8',
      )
    }
  }
}

function unsupportedContentType(): JsonBodyError {
  return new JsonBodyError(
    415,
    'unsupported_content_type',
    'content-type must be application/json with an optional utf-8 charset',
  )
}

function parseContentLengthHeader(headers: HeaderBag): number | undefined {
  const contentLength = getHeader(headers, 'content-length')
  if (contentLength === undefined) {
    return undefined
  }

  if (!/^(0|[1-9][0-9]*)$/.test(contentLength)) {
    throw new JsonBodyError(400, 'invalid_content_length', 'content-length must be a non-negative integer')
  }

  const parsedValue = Number(contentLength)
  if (!Number.isSafeInteger(parsedValue)) {
    throw new JsonBodyError(400, 'invalid_content_length', 'content-length must be a safe integer')
  }

  return parsedValue
}

function normalizeChunk(chunk: Uint8Array | ArrayBuffer | string): Buffer {
  if (typeof chunk === 'string') {
    return Buffer.from(chunk)
  }

  if (chunk instanceof ArrayBuffer) {
    return Buffer.from(chunk)
  }

  return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
}

function getHeader(headers: HeaderBag, name: string): string | undefined {
  if ('get' in headers && typeof headers.get === 'function') {
    return headers.get(name) ?? undefined
  }

  for (const [headerName, headerValue] of Object.entries(headers)) {
    if (headerName.toLowerCase() !== name) {
      continue
    }

    if (typeof headerValue === 'string') {
      return headerValue
    }

    if (Array.isArray(headerValue)) {
      throw new JsonBodyError(
        400,
        'duplicate_header',
        `${name} header must occur once`,
      )
    }
  }

  return undefined
}
