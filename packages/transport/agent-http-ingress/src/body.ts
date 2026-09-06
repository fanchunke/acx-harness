import { Buffer } from 'node:buffer'
import { TextDecoder } from 'node:util'

import type { HeaderBag } from './auth.js'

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

  for await (const chunk of request) {
    const bufferChunk = normalizeChunk(chunk)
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
