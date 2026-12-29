import { memo, useEffect, useRef } from 'react'
import { usePreferences } from './Preferences'

// A deterministic, non-interactive backdrop. Draw once per size or theme,
// never in the pointer, zoom or playback loops. Lines and real entities live
// in the accessible SVG above it.
function paint(ctx: CanvasRenderingContext2D, w: number, h: number, dark: boolean) {
  let seed = 7917
  const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646
  const scatter = () => random() + random() + random() - 1.5
  const clouds = dark
    ? ['#34bfc2', '#328fd4', '#8a80ea', '#b68bdd', '#faab8b']
    : ['#57d2bb', '#66bbf5', '#9389fa', '#d8aff7', '#ffc288']
  function glow(x: number, y: number, r: number, ink: string, alpha: number) {
    ctx.globalAlpha = alpha
    const grad = ctx.createRadialGradient(x, y, 0, x, y, r)
    grad.addColorStop(0, ink)
    grad.addColorStop(1, ink + '00')
    ctx.fillStyle = grad
    ctx.fillRect(x - r, y - r, r * 2, r * 2)
  }
  const unit = Math.min(w, h)
  // Offset the elliptical arms. A soft channel leaves space at the centre.
  function arm(t: number, side: number, spread: number) {
    const theta = t * 3.85 + side * Math.PI - 0.85
    const radius = 0.09 + 0.51 * t + scatter() * spread
    const x = radius * Math.cos(theta)
    const y = radius * Math.sin(theta)
    return [w * (0.5 + x * 0.95 + y * 0.25), h * (0.48 + y * 0.61 - x * 0.39)]
  }
  for (let i = 0; i < 178; i++) {
    const t = random(),
      side = i % 2
    const [x, y] = arm(t, side, 0.15)
    const tone = side ? (t < 0.42 ? 1 : t < 0.84 ? 0 : 1) : t > 0.73 ? 3 : 2
    glow(x, y, unit * (0.064 + random() * 0.22), clouds[i % 13 ? tone : 4], 0.022 + random() * 0.04)
  }
  const dust = Math.min(3100, Math.floor((w * h) / 183))
  for (let i = 0; i < dust; i++) {
    const [x, y] = i % 3 ? arm(random(), i % 2, 0.19) : [random() * w, random() * h]
    const r = 0.22 + random() ** 3 * 0.91
    ctx.fillStyle = dark || i % 3 === 0 ? '#ffffff' : i % 2 ? '#547dc9' : '#6971c3'
    ctx.globalAlpha = (0.11 + random() * 0.54) * (dark || i % 3 === 0 ? 1 : 0.68)
    ctx.beginPath()
    ctx.arc(x, y, r, 0, Math.PI * 2)
    ctx.fill()
  }
  for (let i = 0; i < Math.min(32, dust / 65); i++) {
    const [x, y] = arm(random(), i % 2, 0.23)
    const r = random() * 3.6 + 1.5
    glow(x, y, r * 2.5, '#ffffff', dark ? 0.24 : 0.83)
    ctx.globalAlpha = 0.5 + random() * 0.43
    ctx.fillStyle = dark || i % 2 ? '#ffffff' : '#7a96d5'
    ctx.beginPath()
    ctx.moveTo(x - r, y)
    ctx.quadraticCurveTo(x, y, x, y - r * 1.35)
    ctx.quadraticCurveTo(x, y, x + r, y)
    ctx.quadraticCurveTo(x, y, x, y + r * 1.35)
    ctx.quadraticCurveTo(x, y, x - r, y)
    ctx.fill()
  }
  ctx.globalAlpha = 1
}

export const KnowledgeNebula = memo(function KnowledgeNebula({ w, h }: { w: number; h: number }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const { dark } = usePreferences()
  useEffect(() => {
    const target = canvas.current!
    const context = target.getContext('2d')
    if (!context) return
    const id = requestAnimationFrame(() => {
      const density = Math.min(1.5, window.devicePixelRatio, Math.sqrt(2_000_000 / (w * h)))
      target.width = Math.ceil(w * density)
      target.height = Math.ceil(h * density)
      context.scale(density, density)
      paint(context, w, h, dark)
    })
    return () => cancelAnimationFrame(id)
  }, [w, h, dark])
  return <canvas className="ks-nebula" aria-hidden="true" ref={canvas} />
})
