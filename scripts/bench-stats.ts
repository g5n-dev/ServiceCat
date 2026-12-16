// Nearest rank. Leave the chronological input untouched for later diagnostics.
export function latency(samples: number[]) {
  if (!samples.length || samples.some((value) => !Number.isFinite(value) || value < 0))
    throw new RangeError('Expected finite, non-negative latency samples')
  const sorted = [...samples].sort((a, b) => a - b)
  const n = sorted.length
  const at = (p: number) => +sorted[Math.ceil(n * p) - 1].toFixed(2)
  return { n, p50Ms: at(0.5), p95Ms: at(0.95), ...(n >= 100 ? { p99Ms: at(0.99) } : {}), maxMs: at(1) }
}
