import { describe, expect, it } from 'vitest'

import {
  ProtocolValidationError,
  countUnicodeScalars,
  parseTurnRequest,
} from '../src/protocol.js'

const VALID_REQUEST = {
  requestId: 'turn:abc_123.456-xyz',
  sessionId: '0198f0c7-4a7c-7b24-9b6f-3e196d2cb4a1',
  tenantId: 'tenant-1',
  appId: 'support-app',
  userId: 'user_123',
  channel: 'web',
  message: 'hello',
  metadata: {} as Record<string, string>,
}

function request(overrides: Partial<typeof VALID_REQUEST> = {}): typeof VALID_REQUEST {
  return { ...VALID_REQUEST, ...overrides }
}

describe('parseTurnRequest', () => {
  it('accepts the complete ACX turn identity and opaque Go session identifiers', () => {
    expect(
      parseTurnRequest(VALID_REQUEST),
    ).toEqual(VALID_REQUEST)

    expect(parseTurnRequest(request({
      requestId: 'turn-2',
      sessionId: '1987654321098765432',
    }))).toMatchObject({ sessionId: '1987654321098765432' })
  })

  it.each(['tenantId', 'appId', 'userId', 'channel'] as const)(
    'requires the ACX binding field %s',
    (field) => {
      const input: Record<string, unknown> = { ...VALID_REQUEST }
      delete input[field]

      expect(() => parseTurnRequest(input)).toThrow(`missing required field "${field}"`)
    },
  )

  it.each(['tenantId', 'appId', 'userId'] as const)(
    'rejects unsafe or oversized %s values',
    (field) => {
      expect(() => parseTurnRequest(request({ [field]: '' }))).toThrow(field)
      expect(() => parseTurnRequest(request({ [field]: '../unsafe' }))).toThrow(field)
      expect(() => parseTurnRequest(request({ [field]: `x${'a'.repeat(128)}` }))).toThrow(field)
    },
  )

  it('accepts bounded channel ids and rejects unsafe or oversized values', () => {
    expect(parseTurnRequest(request({ channel: 'contact-center:web_v2' }))).toMatchObject({
      channel: 'contact-center:web_v2',
    })

    expect(() => parseTurnRequest(request({ channel: '' }))).toThrow(/channel/)
    expect(() => parseTurnRequest(request({ channel: '../web' }))).toThrow(/channel/)
    expect(() => parseTurnRequest(request({ channel: `c${'x'.repeat(32)}` }))).toThrow(/channel/)
  })

  it('rejects unexpected fields', () => {
    expect(() =>
      parseTurnRequest({
        ...VALID_REQUEST,
        extra: true,
      }),
    ).toThrowError(ProtocolValidationError)
  })

  it('copies and freezes bounded string metadata', () => {
    const input = request({ metadata: { locale: 'zh-CN', segment: '会员' } })
    const parsed = parseTurnRequest(input)

    expect(parsed.metadata).toEqual({ locale: 'zh-CN', segment: '会员' })
    expect(parsed.metadata).not.toBe(input.metadata)
    expect(Object.isFrozen(parsed.metadata)).toBe(true)
    input.metadata.locale = 'en-US'
    expect(parsed.metadata.locale).toBe('zh-CN')
  })

  it('requires metadata and rejects invalid entries', () => {
    const missing: Record<string, unknown> = { ...VALID_REQUEST }
    delete missing.metadata
    expect(() => parseTurnRequest(missing)).toThrow('missing required field "metadata"')
    expect(() => parseTurnRequest(request({ metadata: [] as never }))).toThrow(/metadata.*JSON object/)
    expect(() => parseTurnRequest(request({ metadata: { locale: 1 } as never })))
      .toThrow(/metadata\.locale.*string/)
    expect(() => parseTurnRequest(request({ metadata: { 'bad\0key': 'value' } })))
      .toThrow(/control characters/)
    expect(() => parseTurnRequest(request({ metadata: { '': 'value' } })))
      .toThrow(/keys must not be empty/)
  })

  it('enforces metadata entry and UTF-8 byte limits', () => {
    const tooMany = Object.fromEntries(
      Array.from({ length: 65 }, (_, index) => [`key-${index}`, 'value']),
    )
    expect(() => parseTurnRequest(request({ metadata: tooMany }))).toThrow(/exceeds 64 entries/)
    expect(() => parseTurnRequest(request({ metadata: { ['😀'.repeat(33)]: 'value' } })))
      .toThrow(/key exceeds 128 UTF-8 bytes/)
    expect(() => parseTurnRequest(request({ metadata: { key: '😀'.repeat(1025) } })))
      .toThrow(/metadata\.key.*4096 UTF-8 bytes/)
  })

  it('rejects request ids outside the approved wire pattern', () => {
    expect(() =>
      parseTurnRequest(request({
        requestId: 'bad request id',
      })),
    ).toThrow(/requestId/)
  })

  it('rejects unsafe or oversized session identifiers', () => {
    expect(() =>
      parseTurnRequest(request({
        sessionId: '../tenant/session',
      })),
    ).toThrow(/sessionId/)

    expect(() =>
      parseTurnRequest(request({
        sessionId: `s${'x'.repeat(128)}`,
      })),
    ).toThrow(/sessionId/)
  })

  it('counts Unicode scalar values for message limits', () => {
    expect(countUnicodeScalars('A😀𐐷')).toBe(3)

    expect(
      parseTurnRequest(
        request({ message: '😀' }),
        { maxMessageScalars: 1 },
      ),
    ).toMatchObject({ message: '😀' })

    expect(() =>
      parseTurnRequest(
        request({ message: '😀x' }),
        { maxMessageScalars: 1 },
      ),
    ).toThrow(/exceeds 1 Unicode scalar values/)
  })

  it('rejects empty messages and enforces the default 32768-scalar maximum', () => {
    expect(() =>
      parseTurnRequest(request({
        message: '',
      })),
    ).toThrow(/at least 1 Unicode scalar value/)

    expect(() =>
      parseTurnRequest(request({
        message: 'a'.repeat(32769),
      })),
    ).toThrow(/exceeds 32768 Unicode scalar values/)
  })

  it('rejects lone surrogates in the message', () => {
    expect(() =>
      parseTurnRequest(request({
        message: '\ud800',
      })),
    ).toThrow(/lone high surrogate/)
  })
})
