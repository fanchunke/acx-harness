import { describe, expect, it } from 'vitest'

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
