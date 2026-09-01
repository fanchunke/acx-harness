import { createHash, timingSafeEqual } from 'node:crypto'

/**
 * Header bag accepted by the protocol helpers.
 */
export type HeaderBag =
  | Record<string, string | readonly string[] | undefined>
  | {
      get(name: string): string | null
    }

/**
 * Request shape required by bearer-token authorization.
 */
export interface BearerAuthRequest {
  readonly headers: HeaderBag
}

/**
 * Per-request bearer token lookup.
 */
export type BearerTokenResolver<TRequest extends BearerAuthRequest> = (
  request: TRequest,
) => Promise<string | null | undefined> | string | null | undefined

/**
 * Protocol minimum bearer token size in UTF-8 bytes.
 */
export const MINIMUM_BEARER_TOKEN_UTF8_BYTES = 32

/**
 * Raised when bearer authorization fails or is misconfigured.
 */
export class BearerAuthError extends Error {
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
    this.name = 'BearerAuthError'
    this.status = status
    this.code = code
  }
}

/**
 * Validate the Authorization header against a resolver-provided bearer token.
 *
 * @param request Request carrying the Authorization header.
 * @param resolveExpectedToken Per-request token lookup.
 * @throws {BearerAuthError} When the request is unauthorized or resolver output is invalid.
 */
export async function authorizeBearerRequest<TRequest extends BearerAuthRequest>(
  request: TRequest,
  resolveExpectedToken: BearerTokenResolver<TRequest>,
): Promise<void> {
  const authorizationHeader = getHeader(request.headers, 'authorization')
  if (authorizationHeader === undefined) {
    throw new BearerAuthError(
      401,
      'missing_authorization',
      'authorization header is required',
    )
  }

  const presentedToken = parseBearerAuthorizationHeader(authorizationHeader)
  if (presentedToken === null) {
    throw new BearerAuthError(
      401,
      'invalid_authorization',
      'authorization header must use the Bearer scheme',
    )
  }

  if (!hasMinimumUtf8Length(presentedToken)) {
    throw new BearerAuthError(
      401,
      'invalid_authorization',
      `bearer token must be at least ${MINIMUM_BEARER_TOKEN_UTF8_BYTES} UTF-8 bytes`,
    )
  }

  const expectedToken = await resolveExpectedToken(request)
  if (typeof expectedToken !== 'string' || !hasMinimumUtf8Length(expectedToken)) {
    throw new BearerAuthError(
      500,
      'invalid_bearer_resolver_token',
      `resolver must return a bearer token with at least ${MINIMUM_BEARER_TOKEN_UTF8_BYTES} UTF-8 bytes`,
    )
  }

  if (!compareBearerTokens(expectedToken, presentedToken)) {
    throw new BearerAuthError(401, 'invalid_token', 'bearer token mismatch')
  }
}

/**
 * Parse a bearer token from an Authorization header.
 *
 * @param headerValue Raw Authorization header value.
 * @returns Token string, or null when the header does not contain a bearer token.
 */
export function parseBearerAuthorizationHeader(headerValue: string): string | null {
  const match = /^Bearer +([^,\s]+)$/iu.exec(headerValue)
  return match?.[1] ?? null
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
      throw new BearerAuthError(
        401,
        'invalid_authorization',
        'authorization header must occur once',
      )
    }
  }

  return undefined
}

function hasMinimumUtf8Length(value: string): boolean {
  return Buffer.byteLength(value, 'utf8') >= MINIMUM_BEARER_TOKEN_UTF8_BYTES
}

function compareBearerTokens(expectedToken: string, presentedToken: string): boolean {
  const expectedDigest = sha256(expectedToken)
  const presentedDigest = sha256(presentedToken)
  return timingSafeEqual(expectedDigest, presentedDigest)
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}
