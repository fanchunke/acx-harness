/**
 * Allowed SSE event names emitted by the HTTP runtime.
 */
export type SafeSseEventName =
  | 'turn.accepted'
  | 'tool.progress'
  | 'assistant.delta'
  | 'turn.completed'
  | 'turn.failed'

/**
 * Write surface required by the SSE helper.
 */
export interface SseWritable {
  /**
   * Write a serialized event frame. Returns false when backpressure is active.
   */
  write(chunk: string): boolean

  /**
   * Subscribe to the next drain event after backpressure.
   */
  once(event: 'drain', listener: () => void): this
  once(event: 'close', listener: () => void): this
  once(event: 'error', listener: (error: unknown) => void): this

  /**
   * Remove a listener that lost the backpressure settlement race.
   */
  off(event: 'drain', listener: () => void): this
  off(event: 'close', listener: () => void): this
  off(event: 'error', listener: (error: unknown) => void): this
}

/**
 * Safe SSE writer for runtime event emission.
 */
export interface SafeSseWriter {
  /**
   * Serialize and write an SSE event frame.
   *
   * @param event Event name to emit.
   * @param data JSON-serializable event payload.
   */
  write(event: SafeSseEventName, data: unknown): Promise<void>
  /** Write a fixed SSE comment without adding a business event or payload. */
  heartbeat(): Promise<void>
}

const ALLOWED_EVENTS = new Set<SafeSseEventName>([
  'turn.accepted',
  'tool.progress',
  'assistant.delta',
  'turn.completed',
  'turn.failed',
])

/**
 * Create an SSE writer that handles backpressure and sanitizes payloads.
 *
 * @param writable Stream-like destination.
 * @returns Backpressure-aware SSE writer.
 */
export function createSafeSseWriter(writable: SseWritable): SafeSseWriter {
  return {
    async write(event: SafeSseEventName, data: unknown): Promise<void> {
      if (!ALLOWED_EVENTS.has(event)) {
        throw new RangeError(`unsupported SSE event "${event}"`)
      }

      const frame = serializeSseFrame(event, sanitizeSseValue(data))
      await writeFrame(writable, frame)
    },
    heartbeat(): Promise<void> {
      return writeFrame(writable, ': heartbeat\n\n')
    },
  }
}

async function writeFrame(writable: SseWritable, frame: string): Promise<void> {
  if (writable.write(frame)) return
  await new Promise<void>((resolve, reject) => {
    let settled = false

    const cleanup = () => {
      writable.off('drain', resolveOnce)
      writable.off('close', rejectClosed)
      writable.off('error', rejectErrored)
    }

    const resolveOnce = () => {
      if (settled) {
        return
      }

      settled = true
      cleanup()
      resolve()
    }

    const rejectOnce = (reason: unknown) => {
      if (settled) {
        return
      }

      settled = true
      cleanup()
      reject(
        reason instanceof Error
          ? reason
          : new Error(
              reason === undefined
                ? 'SSE writer closed before drain'
                : 'SSE writer failed before drain',
            ),
      )
    }

    const rejectClosed = () => rejectOnce(undefined)
    const rejectErrored = (error: unknown) => rejectOnce(error)

    writable.once('drain', resolveOnce)
    writable.once('close', rejectClosed)
    writable.once('error', rejectErrored)
  })
}

/**
 * Serialize an SSE event frame.
 *
 * @param event Event name to emit.
 * @param data Sanitized payload.
 * @returns SSE frame with event and data fields.
 */
export function serializeSseFrame(event: SafeSseEventName, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function sanitizeSseValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSseValue(item))
  }

  if (value !== null && typeof value === 'object') {
    const sanitizedEntries: Array<[string, unknown]> = []

    for (const [key, childValue] of Object.entries(value)) {
      if (key === 'reasoning' || key === 'raw') {
        continue
      }

      sanitizedEntries.push([key, sanitizeSseValue(childValue)])
    }

    return Object.fromEntries(sanitizedEntries)
  }

  return value
}
