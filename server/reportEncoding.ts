import { once } from 'node:events'
import { createGzip } from 'node:zlib'
import { finished } from 'node:stream/promises'
import { setImmediate } from 'node:timers/promises'

export type EncodedReport = { body: Buffer; decodedBytes?: number }

const slice = 64 * 1024
const backlog = 4 * slice

// Compress completed slices while planning the next rows. Once gzip starts
// the raw chunks can be released. Nothing leaves this private buffer until
// the caller revalidates authorization, history and the selected publication.
export function reportEncoder(compress: boolean, signal: AbortSignal) {
  const raw: Buffer[] = []
  const compressed: Buffer[] = []
  let bytes = 0,
    pending = 0
  let gzip: ReturnType<typeof createGzip> | undefined
  let failure: Error | undefined

  function write(chunk: Buffer) {
    signal.throwIfAborted()
    if (failure) throw failure
    bytes += chunk.length
    raw.push(chunk)
    pending += chunk.length
    if (!compress || pending < (gzip ? slice / 4 : slice)) return
    if (!gzip) {
      gzip = createGzip({ level: 1, chunkSize: slice })
      gzip.on('data', (data: Buffer) => compressed.push(data))
      gzip.on('error', (error) => {
        failure = error
      })
    }
    const part = raw.length === 1 ? raw[0] : Buffer.concat(raw, pending)
    raw.length = pending = 0
    // Small rows are batched. For larger ones, avoid a second copy. Bound
    // queued raw bytes to the backlog plus at most one incoming row.
    if (!gzip.write(part) && gzip.writableLength >= backlog)
      return once(gzip, 'drain', { signal }).then(() => undefined)
  }
  async function finish(): Promise<EncodedReport> {
    if (bytes >= backlog) await setImmediate()
    signal.throwIfAborted()
    if (failure) throw failure
    if (gzip) {
      gzip.end(pending ? Buffer.concat(raw, pending) : undefined)
      await finished(gzip, { signal, cleanup: true })
      signal.throwIfAborted()
      return { body: Buffer.concat(compressed), decodedBytes: bytes }
    }
    const body = raw.length === 1 ? raw[0] : Buffer.concat(raw, bytes)
    if (bytes >= backlog) await setImmediate()
    signal.throwIfAborted()
    return { body }
  }
  return { write, finish, close: () => gzip?.destroy() }
}

export async function encodeCompleteReport(body: Buffer, signal: AbortSignal) {
  const encoder = reportEncoder(true, signal)
  try {
    await encoder.write(body)
    const result = await encoder.finish()
    return result.body.length < body.length ? result : { body }
  } finally {
    encoder.close()
  }
}
