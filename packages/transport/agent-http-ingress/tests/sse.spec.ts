import { describe, expect, it } from 'vitest'

import { createSafeSseWriter, serializeSseFrame } from '../src/sse.js'

describe('createSafeSseWriter', () => {
  it('writes only a fixed comment for a heartbeat and respects backpressure', async () => {
    const writable = new FakeSseWritable([false])
    const writer = createSafeSseWriter(writable)
    let settled = false
    const heartbeat = writer.heartbeat().then(() => { settled = true })

    await Promise.resolve()
    expect(writable.chunks).toEqual([': heartbeat\n\n'])
    expect(settled).toBe(false)
    writable.emit('drain')
    await heartbeat
    expect(settled).toBe(true)
    expect(writable.listenerCount()).toBe(0)
  })

  it.each(['close', 'error'] as const)('cleans up a backpressured heartbeat on %s', async (event) => {
    const writable = new FakeSseWritable([false])
    const heartbeat = createSafeSseWriter(writable).heartbeat()
    if (event === 'close') writable.emit('close')
    else writable.emit('error', new Error('stream failed'))

    await expect(heartbeat).rejects.toThrow(event === 'close' ? /closed before drain/ : /stream failed/)
    expect(writable.listenerCount()).toBe(0)
  })

  it('serializes safe SSE frames', async () => {
    const writable = new FakeSseWritable()
    const writer = createSafeSseWriter(writable)

    await writer.write('turn.accepted', {
      requestId: '550e8400-e29b-41d4-a716-446655440000',
      sessionId: '0198f0c7-4a7c-7b24-9b6f-3e196d2cb4a1',
    })

    expect(writable.chunks).toEqual([
      serializeSseFrame('turn.accepted', {
        requestId: '550e8400-e29b-41d4-a716-446655440000',
        sessionId: '0198f0c7-4a7c-7b24-9b6f-3e196d2cb4a1',
      }),
    ])
  })

  it.each(['called', 'completed', 'failed'] as const)('serializes %s tool progress and waits for drain', async (status) => {
    const writable = new FakeSseWritable([false])
    const writer = createSafeSseWriter(writable)
    const progress = {
      requestId: 'req-1', sessionId: 'session-1', turnId: 3, step: 2,
      toolCallId: 'T1', toolName: 'knowledge_search', status,
    }
    let settled = false
    const pendingWrite = writer.write('tool.progress', progress).then(() => { settled = true })

    await Promise.resolve()
    expect(writable.chunks).toEqual([`event: tool.progress\ndata: ${JSON.stringify(progress)}\n\n`])
    expect(settled).toBe(false)
    writable.emit('drain')
    await pendingWrite
    expect(settled).toBe(true)
    expect(writable.listenerCount()).toBe(0)
  })

  it('strips reasoning and raw fields recursively', async () => {
    const writable = new FakeSseWritable()
    const writer = createSafeSseWriter(writable)

    await writer.write('assistant.delta', {
      delta: 'hello',
      reasoning: 'hidden',
      raw: { leaked: true },
      nested: {
        keep: true,
        raw: 'hidden',
        reasoning: 'hidden',
      },
    })

    expect(writable.chunks[0]).toContain('"delta":"hello"')
    expect(writable.chunks[0]).toContain('"keep":true')
    expect(writable.chunks[0]).not.toContain('reasoning')
    expect(writable.chunks[0]).not.toContain('"raw"')
  })

  it('waits for drain when the writable reports backpressure', async () => {
    const writable = new FakeSseWritable([false])
    const writer = createSafeSseWriter(writable)
    let settled = false

    const pendingWrite = writer.write('turn.completed', { ok: true }).then(() => {
      settled = true
    })

    await Promise.resolve()
    expect(settled).toBe(false)

    writable.emit('drain')
    await pendingWrite

    expect(settled).toBe(true)
    expect(writable.chunks).toHaveLength(1)
    expect(writable.listenerCount()).toBe(0)
  })

  it('rejects when the writable closes before drain', async () => {
    const writable = new FakeSseWritable([false])
    const writer = createSafeSseWriter(writable)

    const pendingWrite = writer.write('turn.completed', { ok: true })
    writable.emit('close')

    await expect(pendingWrite).rejects.toThrow(/closed before drain/)
  })

  it('rejects when the writable errors before drain', async () => {
    const writable = new FakeSseWritable([false])
    const writer = createSafeSseWriter(writable)

    const pendingWrite = writer.write('turn.failed', { error: 'x' })
    writable.emit('error', new Error('stream failed'))

    await expect(pendingWrite).rejects.toThrow(/stream failed/)
  })

  it('rejects unsupported event names', async () => {
    const writable = new FakeSseWritable()
    const writer = createSafeSseWriter(writable)

    await expect(() =>
      writer.write('assistant.reasoning' as never, { hidden: true }),
    ).rejects.toThrow(/unsupported SSE event/)
  })
})

class FakeSseWritable {
  public readonly chunks: string[] = []

  private readonly writeResults: boolean[]
  private drainListeners: Array<() => void> = []
  private closeListeners: Array<() => void> = []
  private errorListeners: Array<(error: unknown) => void> = []

  public constructor(writeResults: boolean[] = []) {
    this.writeResults = [...writeResults]
  }

  public write(chunk: string): boolean {
    this.chunks.push(chunk)
    return this.writeResults.shift() ?? true
  }

  public once(event: 'drain', listener: () => void): this
  public once(event: 'close', listener: () => void): this
  public once(event: 'error', listener: (error: unknown) => void): this
  public once(
    event: 'drain' | 'close' | 'error',
    listener: (() => void) | ((error: unknown) => void),
  ): this {
    if (event === 'drain') {
      this.drainListeners.push(listener as () => void)
    } else if (event === 'close') {
      this.closeListeners.push(listener as () => void)
    } else {
      this.errorListeners.push(listener as (error: unknown) => void)
    }

    return this
  }

  public off(event: 'drain', listener: () => void): this
  public off(event: 'close', listener: () => void): this
  public off(event: 'error', listener: (error: unknown) => void): this
  public off(
    event: 'drain' | 'close' | 'error',
    listener: (() => void) | ((error: unknown) => void),
  ): this {
    if (event === 'drain') {
      this.drainListeners = this.drainListeners.filter(candidate => candidate !== listener)
    } else if (event === 'close') {
      this.closeListeners = this.closeListeners.filter(candidate => candidate !== listener)
    } else {
      this.errorListeners = this.errorListeners.filter(candidate => candidate !== listener)
    }

    return this
  }

  public listenerCount(): number {
    return this.drainListeners.length + this.closeListeners.length + this.errorListeners.length
  }

  public emit(event: 'drain'): boolean
  public emit(event: 'close'): boolean
  public emit(event: 'error', error: unknown): boolean
  public emit(event: 'drain' | 'close' | 'error', error?: unknown): boolean {
    if (event === 'drain') {
      const listeners = this.drainListeners
      this.drainListeners = []

      for (const listener of listeners) {
        listener()
      }

      return listeners.length > 0
    }

    if (event === 'close') {
      const listeners = this.closeListeners
      this.closeListeners = []

      for (const listener of listeners) {
        listener()
      }

      return listeners.length > 0
    }

    const listeners = this.errorListeners
    this.errorListeners = []

    for (const listener of listeners) {
      listener(error)
    }

    return listeners.length > 0
  }
}
