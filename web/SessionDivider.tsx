import { useLayoutEffect, useRef, useState } from 'react'
import { useT } from './i18n'
import type { SessionMemory } from './sessionMemory'

const min = 225
const maximum = 400
export function Divider({ side, memory }: { side: 'left' | 'right'; memory: SessionMemory }) {
  const tr = useT()
  const ref = useRef<HTMLDivElement>(null)
  const [{ width, max }, update] = useState({ width: memory.widths[side] ?? min, max: maximum })
  const neighbor = () =>
    side === 'left' ? ref.current?.previousElementSibling : ref.current?.nextElementSibling
  function set(pixels?: number) {
    const layout = ref.current?.parentElement
    if (!layout) return
    const value = pixels === undefined ? undefined : Math.round(Math.max(min, Math.min(max, pixels)))
    if (value === undefined) layout.style.removeProperty('--' + side)
    else layout.style.setProperty('--' + side, value + 'px')
    memory.widths[side] = value
  }
  useLayoutEffect(() => {
    const layout = ref.current?.parentElement
    const element = neighbor()
    if (!layout || !element) return
    set(memory.widths[side])
    const measure = () => {
      if (!ref.current?.offsetWidth) return
      const percent = parseFloat(getComputedStyle(layout).getPropertyValue('--pane-limit'))
      const max = Math.min(maximum, Math.round((layout.clientWidth * percent) / 100))
      const width = Math.round(element.getBoundingClientRect().width)
      update((before) => (before.width === width && before.max === max ? before : { width, max }))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    observer.observe(layout)
    observer.observe(ref.current!)
    return () => observer.disconnect()
  }, [side, memory])
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      tabIndex={0}
      aria-label={tr(side === 'left' ? '调整会话列表宽度' : '调整运行状态宽度')}
      title={tr('拖动或按方向键调整，双击或按 Enter 复位')}
      aria-valuemin={Math.min(min, max)}
      aria-valuemax={max}
      aria-valuenow={width}
      ref={ref}
      className={'separator ' + side}
      onPointerDown={(e) => {
        if (!e.isPrimary || e.button !== 0) return
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={(e) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
        const box = e.currentTarget.parentElement!.getBoundingClientRect()
        set(side === 'left' ? e.clientX - box.left : box.right - e.clientX)
      }}
      onDoubleClick={() => set()}
      onKeyDown={(e) => {
        if (e.isDefaultPrevented() || e.altKey || e.metaKey || e.ctrlKey) return
        const increment = e.shiftKey ? 32 : 8
        if (e.key === 'Enter') set()
        else if (e.key === 'Home') set(min)
        else if (e.key === 'End') set(max)
        else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          const grow = (side === 'left') === (e.key === 'ArrowRight')
          set((neighbor()?.getBoundingClientRect().width ?? width) + (grow ? increment : -increment))
        } else return
        e.preventDefault()
      }}
    />
  )
}
