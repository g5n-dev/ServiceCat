// Fixed coordinates keep the cloud still between frames, theme changes and
// re-renders. No microphone data is stored in a particle.
// Ported from HubDesk origin/main@39236e9 (web/voiceParticles.ts), kept as a
// dependency-free module so it can be unit tested in Node without a canvas.
export function particleSequence(seed: number) {
  return () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return seed / 4294967296
  }
}

export function makeCloud() {
  const random = particleSequence(193)
  return Array.from({ length: 4800 }, () => {
    const y = 2 * random() - 1
    const rad = Math.sqrt(1 - y * y)
    const angle = random() * 2 * Math.PI
    return {
      y,
      rad,
      angle,
      distance: random() < 0.32 ? Math.cbrt(random()) : 0.92 + (random() + random() - 1) * 0.2,
      drift: 0.12 + random() * 0.28,
      mass: 0.46 + Math.pow(random(), 3) * 1.12,
      phase: 2 * Math.PI * random(),
    }
  })
}

// Rotate the cloud in depth and apply a travelling pressure wave. A small
// number of depth buckets avoids one canvas fill per speck.
export function paintCloud(
  ctx: CanvasRenderingContext2D,
  cloud: ReturnType<typeof makeCloud>,
  size: number,
  radius: number,
  time: number,
  energy: number,
) {
  const { sin, cos, PI } = Math
  const layers = Array.from({ length: 8 }, () => new Path2D())
  const density = Math.min(1, Math.max(0.22, (size / 310) ** 1.6))
  const tilt = 0.34 * sin(time * 0.61) + 0.25
  const ct = cos(tilt),
    st = sin(tilt)
  for (let i = 0; i < cloud.length * density; i++) {
    const { y, rad, angle, distance, drift, mass, phase } = cloud[i]
    const a = angle + time * drift + 0.4 * sin(y * 3 + time * 0.6)
    const z = rad * sin(a)
    const depth = y * st + z * ct
    const ripple = rad * (0.105 * sin(3 * a + y * 4 - time) + 0.065 * cos(2 * a - 5 * y + time))
    const swell = 0.025 * sin(phase + time) + energy * 0.09 * sin(phase + time * 3)
    const scale = (radius * distance * (1 + ripple + swell)) / (1 - depth * 0.1)
    const x = rad * cos(a) * scale
    const yy = (y * ct - z * st) * scale
    const layer = Math.max(0, Math.min(7, Math.floor((1 + depth) * 4)))
    const dot = mass * (0.82 + layer * 0.074 + 0.14 * sin(phase + time * 1.7)) * Math.max(0.7, size / 320)
    layers[layer].moveTo(x + dot, yy)
    layers[layer].arc(x, yy, dot, 0, 2 * PI)
  }
  layers.forEach((dots, i) => {
    ctx.globalAlpha = 0.23 + 0.105 * i
    ctx.fill(dots)
  })
}
