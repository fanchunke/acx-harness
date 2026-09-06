import { describe, expect, it } from 'vitest'

import {
  authorizeBearerRequest,
  parseBearerAuthorizationHeader,
} from '../src/auth.js'

describe('authorizeBearerRequest', () => {
  const validToken = '0123456789abcdef0123456789abcdef'

  it('parses a bearer authorization header', () => {
    expect(parseBearerAuthorizationHeader(`Bearer ${validToken}`)).toBe(validToken)
    expect(parseBearerAuthorizationHeader(`Basic ${validToken}`)).toBeNull()
    expect(parseBearerAuthorizationHeader(`Bearer ${validToken},${validToken}`)).toBeNull()
  })

  it('resolves the expected token for every request', async () => {
    let callCount = 0
    const request = {
      headers: {
        authorization: `Bearer ${validToken}`,
      },
    }

    const resolver = async () => {
      callCount += 1
      return validToken
    }

    await authorizeBearerRequest(request, resolver)
    await authorizeBearerRequest(request, resolver)

    expect(callCount).toBe(2)
  })

  it('rejects presented tokens shorter than 32 UTF-8 bytes', async () => {
    await expect(() =>
      authorizeBearerRequest(
        {
          headers: {
            authorization: 'Bearer short-token',
          },
        },
        async () => validToken,
      ),
    ).rejects.toMatchObject({
      status: 401,
      code: 'invalid_authorization',
    })
  })

  it('rejects resolver tokens shorter than 32 UTF-8 bytes', async () => {
    await expect(() =>
      authorizeBearerRequest(
        {
          headers: {
            authorization: `Bearer ${validToken}`,
          },
        },
        async () => 'too-short',
      ),
    ).rejects.toMatchObject({
      status: 500,
      code: 'invalid_bearer_resolver_token',
    })
  })

  it('rejects mismatched tokens', async () => {
    await expect(() =>
      authorizeBearerRequest(
        {
          headers: {
            authorization: `Bearer ${validToken}`,
          },
        },
        async () => `${validToken}mismatch`,
      ),
    ).rejects.toMatchObject({
      status: 401,
      code: 'invalid_token',
    })
  })

  it('rejects a multi-valued authorization header', async () => {
    await expect(() =>
      authorizeBearerRequest(
        {
          headers: {
            authorization: [`Bearer ${validToken}`, `Bearer ${validToken}`],
          },
        },
        async () => validToken,
      ),
    ).rejects.toMatchObject({
      status: 401,
      code: 'invalid_authorization',
    })
  })
})
