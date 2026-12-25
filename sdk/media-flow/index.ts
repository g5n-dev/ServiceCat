/** One ordered writer per clip. The caller routes acknowledgements to the correct clip. */
export interface DownlinkOptions {
  /** Limit bytes submitted but not yet consumed. Zero selects the legacy, unacknowledged transport. */
  windowBytes: number
  /** Adapt the target to full-window ACK latency, never above windowBytes. Disabled by default. */
  adaptive?: boolean
  /** Optional first target for adaptive mode. Defaults to windowBytes. */
  initialBytes?: number
  signal: AbortSignal
  /** Resolve once the transport accepts the view. Never mutate it or retain it after resolution. */
  write: (chunk: Uint8Array) => Promise<void>
  /** Maximum time without progress during a send, including a manual hold. Defaults to 10 seconds. */
  stallMs?: number
}

export interface DownlinkStats {
  sentBytes: number
  consumedBytes: number
  peakBytes: number
  waitMs: number
  /** Current credit target. Previously submitted bytes may still be draining after a decrease. */
  targetBytes: number
  /** Last observed full-window tail acknowledgement delay. Includes transport and sink. */
  ackMs?: number
  adjustments: number
}

export interface Downlink {
  /** Await before submitting the next buffer. Completion does not imply a playback acknowledgement. */
  send(data: Uint8Array, deadline?: AbortSignal): Promise<void>
  /** Cumulative byte offset, validated against the submitted data. Repeated reports grant no credit. */
  consumed(bytes: number): boolean
  hold(value: boolean): void
  stats(): DownlinkStats
}

export function createDownlink({
  windowBytes,
  initialBytes = windowBytes,
  signal,
  write,
  adaptive = false,
  stallMs = 10_000,
}: DownlinkOptions): Downlink {
  if (!Number.isSafeInteger(windowBytes) || windowBytes < 0) throw new RangeError('Invalid windowBytes')
  if (!Number.isInteger(stallMs) || stallMs < 1 || stallMs > 2_147_483_647)
    throw new RangeError('Invalid stallMs')
  const frameBytes = windowBytes ? 2048 : 16384
  const minimum = Math.min(frameBytes, windowBytes)
  if (
    !Number.isSafeInteger(initialBytes) ||
    initialBytes < minimum ||
    initialBytes > windowBytes ||
    (!adaptive && initialBytes !== windowBytes)
  )
    throw new RangeError('Invalid initialBytes')
  let targetBytes = initialBytes,
    adjustments = 0
  let ackMs: number | undefined
  let probeEnd = 0,
    probeAt = 0
  let progress = 0
  let sentBytes = 0,
    consumedBytes = 0,
    peakBytes = 0,
    waitMs = 0
  let held = false,
    busy = false,
    failed = false
  let waitingSince: number | undefined
  let resume: (() => void) | undefined

  function credit() {
    if (held) return 0
    return windowBytes ? Math.max(0, targetBytes - (sentBytes - consumedBytes)) : frameBytes
  }

  // One tail marker per saturated window, even if ACKs are batched or fragmented.
  // Underfilled traffic never measures source idle time as network delay.
  function observe(now: number) {
    const elapsed = now - probeAt
    probeEnd = 0
    ackMs = Math.round(elapsed)
    const previous = targetBytes
    if (elapsed >= 240) targetBytes = Math.max(minimum, Math.floor(previous / 2))
    else if (elapsed <= 80) targetBytes = Math.min(windowBytes, previous + 1024)
    if (previous !== targetBytes) adjustments++
  }

  function consumed(bytes: number) {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > sentBytes || !windowBytes) return false
    if (failed || signal.aborted) return false
    if (bytes > consumedBytes) {
      consumedBytes = bytes
      if (probeEnd && bytes >= probeEnd) observe(performance.now())
      // After a decrease, several forward ACKs may be needed to clear the excess.
      if (!held && waitingSince !== undefined) {
        progress = performance.now()
        if (credit()) resume?.()
      }
    }
    return true
  }

  function hold(value: boolean) {
    held = value
    if (held) probeEnd = 0
    if (credit()) resume?.()
  }

  async function send(data: Uint8Array, deadline?: AbortSignal) {
    if (busy) throw new Error('Concurrent send')
    if (failed) throw new Error('Downlink closed')
    // Do not create a dependent signal for every TTS chunk. Long-lived
    // provider deadlines otherwise keep a growing list of weak references.
    const extra = deadline !== signal ? deadline : undefined
    signal.throwIfAborted()
    extra?.throwIfAborted()
    if (!data.byteLength) return
    busy = true
    // A single listener and watchdog cover all fragments of this send. Avoid
    // retaining a Promise.race branch (and the caller's buffer) per fragment.
    let rejectStep: (reason: unknown) => void
    const cancel = () => rejectStep(signal.aborted ? signal.reason : extra?.reason)
    progress = performance.now()
    function check() {
      const remaining = stallMs - (performance.now() - progress)
      if (remaining > 0) timer = setTimeout(check, remaining)
      else rejectStep(new DOMException('Downlink stalled', 'TimeoutError'))
    }
    let timer = setTimeout(check, stallMs)
    signal.addEventListener('abort', cancel, { once: true })
    extra?.addEventListener('abort', cancel, { once: true })
    try {
      let offset = 0
      while (offset < data.byteLength) {
        signal.throwIfAborted()
        extra?.throwIfAborted()
        const size = Math.min(credit(), frameBytes, data.byteLength - offset)
        if (!size) {
          waitingSince = performance.now()
          try {
            await new Promise<void>((resolve, reject) => {
              resume = resolve
              rejectStep = reject
            })
          } finally {
            waitMs += performance.now() - waitingSince
            waitingSince = undefined
            resume = undefined
          }
          continue // A hold may have arrived between notification and resumption.
        }
        const chunk = data.subarray(offset, offset + size)
        // A synchronous receiver can acknowledge before write() resolves.
        sentBytes += size
        if (windowBytes) peakBytes = Math.max(peakBytes, sentBytes - consumedBytes)
        progress = performance.now()
        if (adaptive && windowBytes && !probeEnd && sentBytes - consumedBytes === targetBytes) {
          probeAt = progress
          probeEnd = sentBytes
        }
        await new Promise<void>((resolve, reject) => {
          rejectStep = reject
          write(chunk).then(resolve, reject)
        })
        signal.throwIfAborted()
        extra?.throwIfAborted()
        offset += size
        progress = performance.now()
      }
    } catch (error) {
      // A timed-out transport may still own the last write. Never retry on
      // the same writer or allow late completion to start another fragment.
      failed = true
      throw error
    } finally {
      busy = false
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      extra?.removeEventListener('abort', cancel)
    }
  }

  return {
    send,
    consumed,
    hold,
    stats: () => ({
      sentBytes,
      consumedBytes,
      peakBytes,
      targetBytes,
      adjustments,
      ...(ackMs !== undefined && { ackMs }),
      waitMs: Math.round(waitMs + (waitingSince === undefined ? 0 : performance.now() - waitingSince)),
    }),
  }
}
