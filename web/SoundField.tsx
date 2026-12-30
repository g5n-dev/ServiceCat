import { useT } from './i18n'
import { usePreferences } from './Preferences'
import { CatColorContext, catUrl } from './CatMark'
import { makeCloud, paintCloud } from './voiceParticles'
import { useContext, useEffect, useRef, type RefObject } from 'react'
const palettes = {
  emerald: [
    '#79f1da',
    '#1e6a79',
    '22,179,168',
    ['#038e8c', '#00c89a', '#13bdc2', '#149adc', '#2468c1'],
    ['#65ffcf', '#0cdeb8', '#affffc', '#1bcbff', '#6594ff'],
  ],
  blue: [
    '#84d8ff',
    '#15317e',
    '67,145,239',
    ['#1b53c2', '#297de9', '#00b8da', '#429de7', '#514dcd'],
    ['#7693ff', '#42c9ff', '#b2efff', '#3599ff', '#ab8fff'],
  ],
  violet: [
    '#ceadfd',
    '#592b87',
    '162,104,226',
    ['#673bc1', '#9d54dd', '#be71e2', '#7167e4', '#4162c4'],
    ['#e5a1ff', '#d278ff', '#ffd5fb', '#978cff', '#78b5ff'],
  ],
  amber: [
    '#ffd183',
    '#7e380e',
    '209,125,24',
    ['#aa4a14', '#e88715', '#efad28', '#ed7431', '#d34533'],
    ['#ffd681', '#ff9f34', '#ffebaf', '#fa8243', '#ff8480'],
  ],
} as const

/** Project a rippling sphere onto the canvas. Microphone energy changes the radius
 * and the displacement of its surface, with a separate response during playback. */
export function SoundField({
  level,
  speaking,
  active,
  avatar,
}: {
  level: RefObject<number>
  speaking: boolean
  active: boolean
  avatar: boolean
}) {
  const tr = useT()

  const { skin, soundStyle } = usePreferences()
  const catColor = useContext(CatColorContext)
  const canvas = useRef<HTMLCanvasElement>(null)
  const mode = useRef({ speaking, active, avatar })
  mode.current = { speaking, active, avatar }
  useEffect(() => {
    const [lightHalo, darkHalo, dots, lightInk, darkInk] = palettes[skin]
    const element = canvas.current!,
      ctx = element.getContext('2d')!
    const cloud = soundStyle === 'particles' ? makeCloud() : null
    const motion = matchMedia('(prefers-reduced-motion: reduce)')
    let size = 0,
      raf = 0,
      energy = 0,
      prev = 0,
      running = false
    const resize = () => {
      size = element.clientWidth
      const scale = Math.min(2, devicePixelRatio)
      element.width = element.height = size * scale
      ctx.setTransform(scale, 0, 0, scale, 0, 0)
    }
    const observer = new ResizeObserver(() => {
      resize()
      // Resetting the canvas backing store clears the static frame as well.
      if (motion.matches) draw(2, true)
    })
    observer.observe(element)
    resize()
    const { sin, cos, PI } = Math
    const angles = Array.from({ length: 181 }, (_, i) => {
      const a = (2 * PI * i) / 180
      return { a, c: cos(a), s: sin(a) }
    })
    function draw(now: number, force = false) {
      if (!size) return
      if (!force && now - prev < 32) return
      prev = now
      const dark = document.documentElement.dataset.theme === 'dark'
      const { speaking, active, avatar } = mode.current
      const reduced = motion.matches
      const t = reduced ? 2 : now / 1700
      const amount = speaking ? 0.38 + 0.28 * sin(20 * t) + 0.18 * cos(33 * t) : active ? level.current : 0
      energy = reduced ? 0 : energy + (amount - energy) * 0.17
      const r = size * (0.326 + 0.016 * sin(t * 1.9) + 0.042 * energy)
      ctx.clearRect(0, 0, size, size)
      ctx.save()
      ctx.translate(size / 2, size / 2)
      const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, r * 1.48)
      halo.addColorStop(0, dark ? darkHalo + 'aa' : lightHalo + '6a')
      halo.addColorStop(0.73, lightHalo + '1a')
      halo.addColorStop(1, lightHalo + '00')
      ctx.fillStyle = halo
      ctx.fillRect(-size / 2, -size / 2, size, size)
      for (let i = 0; i < 124; i++) {
        const a = i * 2.39996 + t * 0.06,
          rr = r * (1.12 + 0.33 * (0.5 + 0.5 * sin(i * 17 + t * 0.82)))
        ctx.fillStyle = 'rgba(' + dots + ',' + (0.28 + 0.16 * sin(i + 3 * t)) + ')'
        ctx.beginPath()
        ctx.arc(rr * cos(a), rr * sin(a), 0.5 + 0.6 * (i % 3 === 0 ? 1 : 0.4), 0, PI * 2)
        ctx.fill()
      }
      ctx.rotate(-0.38 + 0.14 * sin(0.89 * t))
      const ink = ctx.createLinearGradient(-r * 0.82, -r * 0.88, r * 0.72, r * 0.68)
      for (const [index, color] of (dark ? darkInk : lightInk).entries()) ink.addColorStop(index / 4, color)
      if (cloud) {
        ctx.fillStyle = ink
        paintCloud(ctx, cloud, size, r, t, energy)
      } else {
        ctx.strokeStyle = ink
        for (let j = 0; j < 132; j++) {
          const lat = (j / 131 - 0.5) * PI,
            rad = cos(lat),
            y = sin(lat)
          const rot = 0.8 + 0.56 * cos(t * 0.84 + lat * 3.6) + energy * 0.7,
            cr = cos(rot),
            sr = sin(rot)
          ctx.beginPath()
          for (const { a, c, s } of angles) {
            const x = rad * c,
              z = rad * s
            const ripple =
              1 +
              (0.083 + energy * 0.12) * sin(3 * a + t * 1.4 + lat * 4) * rad +
              0.049 * cos(4 * lat - 1.6 * t + 2 * a) * rad
            const yy = (y * cr + z * sr) * ripple,
              xx = x * ripple
            ctx.lineTo(xx * r, yy * r)
          }
          ctx.closePath()
          ctx.globalAlpha = (dark ? 0.52 : 0.48) * (0.53 + 0.47 * (0.5 + 0.5 * sin(j * 0.16 + t * 1.6)))
          ctx.lineWidth = 0.5 + size * 0.001
          ctx.stroke()
        }
      }
      ctx.rotate(0.38 - 0.14 * sin(0.89 * t))
      ctx.globalAlpha = 1
      if (avatar && logo.complete && logo.naturalWidth) {
        // Work in the cat's viewBox so the headset stays outside the visor.
        const scale = (1.44 * r) / 44
        ctx.scale(scale, scale)
        ctx.translate(-21, -20)
        ctx.drawImage(logo, 0, -2.5, 44, 44)
        if (speaking) {
          ctx.fillStyle = '#163541'
          ctx.beginPath()
          ctx.ellipse(20, 26, 1.8, 0.65 + energy * 2.2, 0, 0, PI * 2)
          ctx.fill()
        }
      }
      ctx.restore()
    }
    const logo = new Image()
    logo.src = catUrl(catColor)
    logo.onload = () => {
      // Static frame may have painted before the cat mark decoded; repaint once.
      if (!running) draw(2, true)
    }

    function loop(now: number) {
      if (!running) return
      draw(now)
      raf = requestAnimationFrame(loop)
    }
    function start() {
      if (running || document.hidden) return
      running = true
      element.dataset.raf = '1'
      raf = requestAnimationFrame(loop)
    }
    function stop() {
      running = false
      cancelAnimationFrame(raf)
      element.dataset.raf = '0'
    }
    // Reduced motion renders a single static frame and never keeps scheduling
    // RAF; the loop also pauses while the tab is hidden and resumes on return.
    function applyMotion() {
      if (motion.matches) {
        stop()
        draw(2, true)
      } else {
        start()
      }
    }
    const onMotion = () => applyMotion()
    const onVisibility = () => {
      if (document.hidden) stop()
      else applyMotion()
    }
    motion.addEventListener('change', onMotion)
    document.addEventListener('visibilitychange', onVisibility)
    applyMotion()
    return () => {
      stop()
      observer.disconnect()
      motion.removeEventListener('change', onMotion)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [level, skin, catColor, soundStyle])
  return (
    <canvas
      className="sound-field"
      data-style={soundStyle}
      ref={canvas}
      aria-label={active ? tr('通话动态声场') : tr('待机声场')}
    />
  )
}
