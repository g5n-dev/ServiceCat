import { particleSequence } from './voiceParticles'

const rise = 680
const absorb = 1280
const clamp = (t: number) => Math.min(1, Math.max(0, t))
const smooth = (t: number) => t * t * (3 - 2 * t)

// Coordinates are relative to the stationary label, not the moving chip.
// Read the actual field so the same trajectory works in both voice layouts.
function flight(anchor: HTMLElement, orb: HTMLCanvasElement, returning: boolean) {
  const pathFound = anchor.querySelector<HTMLElement>('.meteor-path')
  const chipFound = pathFound?.querySelector<HTMLElement>('.meteor-chip')
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  // Without a path or chip the anchor cannot carry a trajectory; keep the
  // legacy CSS track and produce no extra canvas.
  if (!pathFound || !chipFound) return { frame() {}, stop() {} }
  const path = pathFound
  const chip = chipFound
  const random = particleSequence(71 + anchor.offsetTop)
  const tone = getComputedStyle(chip).color
  const accent = getComputedStyle(anchor).getPropertyValue('--accent2').trim()
  const sparks = Array.from({ length: returning ? 148 : 52 }, () => ({
    u: random(),
    v: random(),
    angle: 2 * Math.PI * random(),
    depth: Math.sqrt(random()) * 0.78,
    lift: random() - 0.5,
    size: 0.75 + random() ** 2 * 1.65,
    speed: 0.46 + random() * 0.16,
  }))
  if (ctx) anchor.append(canvas)
  const pulse = orb.animate(
    [{ scale: '1' }, { scale: returning ? '1.045' : '0.974' }, { scale: '1' }],
    {
      delay: returning ? 570 : 0,
      duration: returning ? 700 : 540,
      easing: 'ease-in-out',
    },
  )

  function frame(t: number) {
    const box = anchor.getBoundingClientRect()
    const field = orb.getBoundingClientRect()
    const dx = field.left + field.width / 2 - box.left
    const dy = field.top + field.height / 2 - box.top
    // The sphere pulses via CSS scale. Keep the backing store at its layout
    // size instead of reallocating it every frame during the pulse.
    const radius = Math.min(orb.clientWidth, orb.clientHeight) * 0.326
    const right = dx >= box.width / 2
    if (!returning) {
      // The chip is opaque from the first frame. Depth comes from scale and lift.
      const p = 1 - (1 - t) ** 2.35
      const x = (dx - box.width / 2) * (1 - p)
      const y = (dy - box.height / 2) * (1 - p) - Math.sin(p * Math.PI) * radius * 0.27
      path.style.transform = `translate(${x}px, ${y}px) scale(${0.44 + 0.56 * p})`
    } else {
      // Dissolve from the edge nearest the sphere. Each strip releases its
      // own specks as the soft edge passes over it, including the text.
      const edge = (138 * t) / 0.4 - 19
      const direction = right ? 'left' : 'right'
      path.style.maskImage = `linear-gradient(to ${direction}, transparent ${edge - 18}%, black ${edge + 18}%)`
      path.style.opacity = String(1 - smooth(clamp(t / 0.4)))
    }
    if (!ctx) return
    const pad = Math.ceil(radius * 0.9 + 24)
    const left = Math.floor(Math.min(0, dx) - pad)
    const top = Math.floor(Math.min(0, dy) - pad)
    const width = Math.ceil(Math.max(box.width, dx) + pad - left)
    const height = Math.ceil(Math.max(box.height, dy) + pad - top)
    const dpr = Math.min(2, window.devicePixelRatio)
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr)
      canvas.height = Math.round(height * dpr)
      canvas.style.width = width + 'px'
      canvas.style.height = height + 'px'
    }
    canvas.style.left = left + 'px'
    canvas.style.top = top + 'px'
    ctx.setTransform(dpr, 0, 0, dpr, -left * dpr, -top * dpr)
    ctx.clearRect(left, top, width, height)
    for (const dot of sparks) {
      const delay = returning ? (right ? 1 - dot.u : dot.u) * 0.3 + dot.v * 0.06 : dot.v * 0.18
      const progress = (t - delay) / (returning ? dot.speed : 0.79)
      if (progress < 0 || progress >= 1) continue
      const p = returning ? smooth(progress) : (1 - progress) ** 2
      const spread = Math.sin(p * Math.PI)
      const angle = dot.angle + p * 1.35
      const x = box.width * dot.u * (1 - p) + (dx + radius * dot.depth * Math.cos(angle)) * p
      const y = box.height * dot.v * (1 - p) + (dy + radius * dot.depth * Math.sin(angle)) * p
      const curl = spread * Math.min(radius, 95)
      ctx.fillStyle = dot.v < 0.4 ? accent : tone
      ctx.globalAlpha = (0.58 + 0.42 * dot.u) * (1 - smooth(clamp((progress - 0.5) * 2)))
      ctx.beginPath()
      ctx.arc(
        x + curl * (dot.v - 0.5) * 0.72,
        y + curl * (dot.lift - 0.28),
        dot.size * (1 - progress * 0.36),
        0,
        2 * Math.PI,
      )
      ctx.fill()
    }
  }
  return {
    frame,
    stop() {
      pulse.cancel()
      canvas.remove()
      path.style.transform = path.style.maskImage = path.style.opacity = ''
    },
  }
}

export function animateMeteor(anchor: HTMLElement, emergedAt: number, expires: number) {
  const orb = anchor
    .closest('.call-field, .voice-center')
    ?.querySelector<HTMLCanvasElement>('canvas.sound-field')
  let raf = 0
  let timer = 0
  let animation: ReturnType<typeof flight> | undefined
  function stop() {
    cancelAnimationFrame(raf)
    clearTimeout(timer)
    animation?.stop()
    animation = undefined
  }
  function step() {
    const now = Date.now()
    const returning = now >= expires - absorb
    const stage = returning ? 'absorbing' : now < emergedAt + rise ? 'emerging' : 'holding'
    if (anchor.dataset.stage !== stage) {
      stop()
      anchor.dataset.stage = stage
    }
    if (!orb) return
    if (stage === 'holding') {
      // No canvas, animation frames or polling while an approval is pending.
      if (Number.isFinite(expires)) timer = window.setTimeout(step, expires - absorb - now)
      return
    }
    animation ??= flight(anchor, orb, returning)
    animation.frame(clamp(returning ? 1 - (expires - now) / absorb : (now - emergedAt) / rise))
    if (now < expires) raf = requestAnimationFrame(step)
  }
  if (orb) step()
  return () => {
    stop()
    delete anchor.dataset.stage
  }
}
