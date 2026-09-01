import { describe, expect, it } from 'vitest'

import {
  ProtocolValidationError,
  countUnicodeScalars,
  parseTurnRequest,
} from '../src/protocol.js'

describe('parseTurnRequest', () => {
  it('accepts wire-spec request ids and opaque Go session identifiers', () => {
    expect(
      parseTurnRequest({
        requestId: 'turn:abc_123.456-xyz',
        sessionId: '0198f0c7-4a7c-7b24-9b6f-3e196d2cb4a1',
        message: 'hello',
      }),
    ).toEqual({
      requestId: 'turn:abc_123.456-xyz',
      sessionId: '0198f0c7-4a7c-7b24-9b6f-3e196d2cb4a1',
      message: 'hello',
    })

    expect(parseTurnRequest({
      requestId: 'turn-2',
      sessionId: '1987654321098765432',
      message: 'hello',
    })).toMatchObject({ sessionId: '1987654321098765432' })
  })

  it('rejects unexpected fields', () => {
    expect(() =>
      parseTurnRequest({
        requestId: 'turn-1',
        sessionId: '0198f0c7-4a7c-7b24-9b6f-3e196d2cb4a1',
        message: 'hello',
        extra: true,
      }),
    ).toThrowError(ProtocolValidationError)
  })

  it('rejects request ids outside the approved wire pattern', () => {
    expect(() =>
      parseTurnRequest({
        requestId: 'bad request id',
        sessionId: '0198f0c7-4a7c-7b24-9b6f-3e196d2cb4a1',
        message: 'hello',
      }),
    ).toThrow(/requestId/)
  })

  it('rejects unsafe or oversized session identifiers', () => {
    expect(() =>
      parseTurnRequest({
        requestId: 'turn-1',
        sessionId: '../tenant/session',
        message: 'hello',
      }),
    ).toThrow(/sessionId/)

    expect(() =>
      parseTurnRequest({
        requestId: 'turn-1',
        sessionId: `s${'x'.repeat(128)}`,
        message: 'hello',
      }),
    ).toThrow(/sessionId/)
  })

  it('counts Unicode scalar values for message limits', () => {
    expect(countUnicodeScalars('A😀𐐷')).toBe(3)

    expect(
      parseTurnRequest(
        {
          requestId: 'turn-1',
          sessionId: '0198f0c7-4a7c-7b24-9b6f-3e196d2cb4a1',
          message: '😀',
        },
        { maxMessageScalars: 1 },
      ),
    ).toMatchObject({ message: '😀' })

    expect(() =>
      parseTurnRequest(
        {
          requestId: 'turn-1',
          sessionId: '0198f0c7-4a7c-7b24-9b6f-3e196d2cb4a1',
          message: '😀x',
        },
        { maxMessageScalars: 1 },
      ),
    ).toThrow(/exceeds 1 Unicode scalar values/)
  })

  it('rejects empty messages and enforces the default 32768-scalar maximum', () => {
    expect(() =>
      parseTurnRequest({
        requestId: 'turn-1',
        sessionId: '0198f0c7-4a7c-7b24-9b6f-3e196d2cb4a1',
        message: '',
      }),
    ).toThrow(/at least 1 Unicode scalar value/)

    expect(() =>
      parseTurnRequest({
        requestId: 'turn-1',
        sessionId: '0198f0c7-4a7c-7b24-9b6f-3e196d2cb4a1',
        message: 'a'.repeat(32769),
      }),
    ).toThrow(/exceeds 32768 Unicode scalar values/)
  })

  it('rejects lone surrogates in the message', () => {
    expect(() =>
      parseTurnRequest({
        requestId: 'turn-1',
        sessionId: '0198f0c7-4a7c-7b24-9b6f-3e196d2cb4a1',
        message: '\ud800',
      }),
    ).toThrow(/lone high surrogate/)
  })
})
