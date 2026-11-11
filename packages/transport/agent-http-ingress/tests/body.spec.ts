import { afterEach, describe, expect, it, vi } from 'vitest'

import { readJsonRequestBody } from '../src/body.js'

describe('readJsonRequestBody', () => {
  it('parses a JSON request body with an application/json content-type', async () => {
    const body = await readJsonRequestBody(
      createRequest(
        {
          'content-type': 'application/json; charset="UTF-8"',
          'content-length': '17',
        },
        ['{"message":"ok"}'],
      ),
      { maxBytes: 64 },
    )

    expect(body).toEqual({ message: 'ok' })
  })

  it('rejects non-JSON content-types', async () => {
    await expect(() =>
      readJsonRequestBody(
        createRequest(
          {
            'content-type': 'text/plain',
          },
          ['{"message":"ok"}'],
        ),
        { maxBytes: 64 },
      ),
    ).rejects.toMatchObject({
      status: 415,
      code: 'unsupported_content_type',
    })
  })

  it('rejects application plus-json content-types', async () => {
    await expect(() =>
      readJsonRequestBody(
        createRequest(
          {
            'content-type': 'application/problem+json',
          },
          ['{"message":"ok"}'],
        ),
        { maxBytes: 64 },
      ),
    ).rejects.toMatchObject({
      status: 415,
      code: 'unsupported_content_type',
    })
  })

  it('rejects non-utf-8 charsets', async () => {
    await expect(() =>
      readJsonRequestBody(
        createRequest(
          {
            'content-type': 'application/json; charset=latin1',
          },
          ['{"message":"ok"}'],
        ),
        { maxBytes: 64 },
      ),
    ).rejects.toMatchObject({
      status: 415,
      code: 'unsupported_charset',
    })
  })

  it('rejects unknown or repeated content-type parameters', async () => {
    for (const contentType of [
      'application/json; profile=example',
      'application/json; charset=utf-8; charset=utf-8',
    ]) {
      await expect(() =>
        readJsonRequestBody(
          createRequest(
            { 'content-type': contentType },
            ['{"message":"ok"}'],
          ),
          { maxBytes: 64 },
        ),
      ).rejects.toMatchObject({
        status: 415,
        code: 'unsupported_content_type',
      })
    }
  })

  it('rejects multi-valued singleton body headers', async () => {
    await expect(() =>
      readJsonRequestBody(
        createRequest(
          {
            'content-type': ['application/json', 'application/json'],
          },
          ['{"message":"ok"}'],
        ),
        { maxBytes: 64 },
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: 'duplicate_header',
    })
  })

  it('rejects oversized content-length values before reading the stream', async () => {
    let reads = 0

    await expect(() =>
      readJsonRequestBody(
        createRequest(
          {
            'content-type': 'application/json',
            'content-length': '1000',
          },
          [
            () => {
              reads += 1
              return '{"message":"ok"}'
            },
          ],
        ),
        { maxBytes: 64 },
      ),
    ).rejects.toMatchObject({
      status: 413,
      code: 'content_length_too_large',
    })

    expect(reads).toBe(0)
  })

  it('rejects bodies that grow beyond the byte limit while streaming', async () => {
    await expect(() =>
      readJsonRequestBody(
        createRequest(
          {
            'content-type': 'application/json',
          },
          ['{"message":"', 'this payload is too large', '"}'],
        ),
        { maxBytes: 16 },
      ),
    ).rejects.toMatchObject({
      status: 413,
      code: 'body_too_large',
    })
  })

  it('rejects invalid UTF-8', async () => {
    await expect(() =>
      readJsonRequestBody(
        createRequest(
          {
            'content-type': 'application/json',
          },
          [Uint8Array.from([0xc3, 0x28])],
        ),
        { maxBytes: 64 },
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_utf8',
    })
  })

  it('rejects invalid JSON payloads', async () => {
    await expect(() =>
      readJsonRequestBody(
        createRequest(
          {
            'content-type': 'application/json',
          },
          ['{"message":'],
        ),
        { maxBytes: 64 },
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_json',
    })
  })
})

describe('request body read deadline and cancellation', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('bounds a stalled body with the default deadline without waiting for return', async () => {
    vi.useFakeTimers()
    const next = vi.fn(() => new Promise<IteratorResult<string>>(() => {}))
    const close = vi.fn(() => new Promise<IteratorResult<string>>(() => {}))
    const body = readJsonRequestBody({
      headers: { 'content-type': 'application/json' },
      [Symbol.asyncIterator]: () => ({ next, return: close }),
    }, { maxBytes: 64 })
    const rejected = expect(body).rejects.toMatchObject({ status: 408, code: 'body_timeout' })

    await vi.advanceTimersByTimeAsync(9_999)
    expect(close).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await rejected
    expect(next).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not extend the total deadline when partial chunks keep arriving', async () => {
    vi.useFakeTimers()
    let deliver: ((value: IteratorResult<string>) => void) | undefined
    const next = vi.fn(() => new Promise<IteratorResult<string>>((resolve) => { deliver = resolve }))
    const close = vi.fn(async (): Promise<IteratorResult<string>> => ({ done: true, value: undefined }))
    const body = readJsonRequestBody({
      headers: { 'content-type': 'application/json' },
      [Symbol.asyncIterator]: () => ({ next, return: close }),
    }, { maxBytes: 64, timeoutMs: 100 })
    const rejected = expect(body).rejects.toMatchObject({ status: 408, code: 'body_timeout' })

    await vi.advanceTimersByTimeAsync(40)
    deliver?.({ done: false, value: '{' })
    await vi.advanceTimersByTimeAsync(40)
    deliver?.({ done: false, value: '"message":' })
    await vi.advanceTimersByTimeAsync(20)
    await rejected
    expect(next).toHaveBeenCalledTimes(3)
    expect(close).toHaveBeenCalledOnce()
    // A late chunk can settle the pending next(), but cannot restart reading.
    deliver?.({ done: false, value: '"late"}' })
    await Promise.resolve()
    expect(next).toHaveBeenCalledTimes(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects pre-cancelled reads before creating an iterator', async () => {
    vi.useFakeTimers()
    const abort = new AbortController()
    const reason = new Error('connection closed')
    abort.abort(reason)
    const iterator = vi.fn(async function* () { yield '{}' })

    await expect(readJsonRequestBody({
      headers: { 'content-type': 'application/json' },
      [Symbol.asyncIterator]: iterator,
    }, { maxBytes: 64, signal: abort.signal })).rejects.toBe(reason)
    expect(iterator).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels an in-flight read and removes its deadline and abort listener', async () => {
    vi.useFakeTimers()
    const abort = new AbortController()
    const add = vi.spyOn(abort.signal, 'addEventListener')
    const remove = vi.spyOn(abort.signal, 'removeEventListener')
    const reason = new Error('connection closed')
    const close = vi.fn(async (): Promise<IteratorResult<string>> => ({ done: true, value: undefined }))
    const body = readJsonRequestBody({
      headers: { 'content-type': 'application/json' },
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<string>>(() => {}),
        return: close,
      }),
    }, { maxBytes: 64, signal: abort.signal })
    const rejected = expect(body).rejects.toBe(reason)

    abort.abort(reason)
    await rejected
    expect(close).toHaveBeenCalledOnce()
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0]?.[1])
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['{}', '{', 'x'.repeat(65)])('cleans up after completed or invalid input %j', async (input) => {
    vi.useFakeTimers()
    const abort = new AbortController()
    const add = vi.spyOn(abort.signal, 'addEventListener')
    const remove = vi.spyOn(abort.signal, 'removeEventListener')
    const body = readJsonRequestBody(createRequest(
      { 'content-type': 'application/json' }, [input],
    ), { maxBytes: 64, signal: abort.signal })

    if (input === '{}') await expect(body).resolves.toEqual({})
    else await expect(body).rejects.toMatchObject({ name: 'JsonBodyError' })

    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0]?.[1])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('preserves the read error when iterator cleanup rejects', async () => {
    vi.useFakeTimers()
    const readError = new Error('read failed')
    const close = vi.fn(async () => { throw new Error('cleanup failed') })
    await expect(readJsonRequestBody({
      headers: { 'content-type': 'application/json' },
      [Symbol.asyncIterator]: () => ({
        next: async () => { throw readError },
        return: close,
      }),
    }, { maxBytes: 64 })).rejects.toBe(readError)
    expect(close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
    'rejects invalid timeout %s', async (timeoutMs) => {
      await expect(readJsonRequestBody(createRequest(
        { 'content-type': 'application/json' }, ['{}'],
      ), { maxBytes: 64, timeoutMs })).rejects.toThrow(RangeError)
    },
  )
})

function createRequest(
  headers: Record<string, string | readonly string[]>,
  chunks: readonly (
    | Uint8Array
    | ArrayBuffer
    | string
    | (() => Uint8Array | ArrayBuffer | string)
  )[],
) {
  return {
    headers,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) {
        yield typeof chunk === 'function' ? chunk() : chunk
      }
    },
  }
}
