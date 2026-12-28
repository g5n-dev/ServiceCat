// Pure timing statistics and gap attribution for the particle RAF probe.
// Kept free of browser / DOM globals so the attribution rules can be unit
// tested in Node alongside the cloud math.
export interface FrameGap {
  t: number
  delta: number
}

export interface Longtask {
  start: number
  dur: number
  name: string
}

export type GapKind = 'blocked' | 'suspended'

export interface AttributedGap {
  t: number
  delta: number
  kind: GapKind
  longtask?: number
}

export interface FrameStats {
  frames: number
  meanMs: number
  p95Ms: number
  maxMs: number
  longFrames: number
}

export function stats(samples: number[]): FrameStats {
  const s = [...samples].sort((a, b) => a - b)
  const mean = samples.reduce((a, b) => a + b, 0) / Math.max(1, samples.length)
  return {
    frames: samples.length,
    meanMs: samples.length ? +mean.toFixed(3) : 0,
    p95Ms: s.length ? +s[Math.floor(s.length * 0.95)].toFixed(3) : 0,
    maxMs: s.length ? +s[s.length - 1].toFixed(3) : 0,
    longFrames: samples.filter((d) => d > 50).length,
  }
}

// A gap is "blocked" only when its interval [t - delta, t] overlaps a real
// longtask entry; otherwise it is a throttled / suspended frame gap rather
// than a main-thread blocking task. Gaps at or below the 50ms long-task
// threshold are always suspended.
export function attributeGaps(
  gaps: FrameGap[],
  longtasks: Longtask[],
): AttributedGap[] {
  return gaps.map(({ t, delta }) => {
    if (delta <= 50) return { t, delta, kind: 'suspended' as const }
    const hit = longtasks.find((lt) => lt.start + lt.dur >= t - delta && lt.start <= t)
    return hit
      ? { t, delta, kind: 'blocked' as const, longtask: +hit.dur.toFixed(2) }
      : { t, delta, kind: 'suspended' as const }
  })
}
