import { useLayoutEffect, useRef, useState, type CSSProperties, type ComponentProps } from 'react'
import { createPortal } from 'react-dom'
import './range-input.css'

type Props = Pick<
  ComponentProps<'input'>,
  'aria-label' | 'aria-describedby' | 'step' | 'className' | 'disabled' | 'onChange'
> & {
  min: number | string
  max: number | string
  value: number
  'aria-valuetext': string
}
type Anchor = { input: HTMLInputElement; mode: 'keyboard' | 'hover' | 'drag' | 'leaving'; pointerId?: number }

// Align with the center of the native thumb, whose travel is one thumb
// diameter shorter than the track. Keep the pointer inside the rounded tip.
function position(input: HTMLInputElement, tip: HTMLElement) {
  const box = input.getBoundingClientRect()
  const { width, height } = tip.getBoundingClientRect()
  const thumb = parseFloat(getComputedStyle(input).getPropertyValue('--thumb-size')) || 13
  const ratio =
    Number(input.max) > Number(input.min)
      ? (input.valueAsNumber - Number(input.min)) / (Number(input.max) - Number(input.min))
      : 0
  const x = box.left + thumb / 2 + Math.max(0, box.width - thumb) * ratio
  const left = Math.max(8, Math.min(innerWidth - width - 8, x - width / 2))
  const below = box.top < height + 16
  tip.dataset.side = below ? 'bottom' : 'top'
  tip.style.left = left + 'px'
  tip.style.top = (below ? box.bottom + 7 : box.top - height - 7) + 'px'
  tip.style.setProperty('--pointer', Math.min(width - 8, Math.max(8, x - left)) + 'px')
}

function RangeTip({
  input,
  text,
  value,
  leaving,
}: {
  input: HTMLInputElement
  text: string
  value: number
  leaving: boolean
}) {
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const tip = ref.current!
    tip.showPopover?.()
    const place = () => position(input, tip)
    const observer = new ResizeObserver(place)
    observer.observe(input)
    // A scrolled editor can clip the track while its viewport is still on screen.
    const visibility = new IntersectionObserver(([entry]) => {
      tip.style.visibility = entry.isIntersecting ? 'visible' : 'hidden'
    })
    visibility.observe(input)
    window.addEventListener('resize', place)
    document.addEventListener('scroll', place, true)
    return () => {
      observer.disconnect()
      visibility.disconnect()
      window.removeEventListener('resize', place)
      document.removeEventListener('scroll', place, true)
    }
  }, [input])
  useLayoutEffect(() => position(input, ref.current!), [input, text, value])
  return createPortal(
    <span className="range-tip" popover="manual" role="tooltip" aria-hidden={leaving || undefined} ref={ref}>
      {text}
    </span>,
    input.closest('dialog') ?? document.body,
  )
}

export function RangeInput({ min, max, value, ...props }: Props) {
  const [anchor, show] = useState<Anchor>()
  const span = Number(max) - Number(min)
  const fraction =
    span > 0 && Number.isFinite(value) ? Math.max(0, Math.min(1, (value - Number(min)) / span)) : 0

  // Native drag capture can end outside the input. Listen only while dragging
  // and never replace the browser's pointer capture or keyboard handling.
  useLayoutEffect(() => {
    if (!anchor || props.disabled) return
    const { input, mode, pointerId } = anchor
    // Fade only on pointer leave. Escape, blur and drag cancellation retire
    // immediately. Re-entry cancels this timer before showing the new value.
    if (mode === 'leaving') {
      const timer = window.setTimeout(() => show(undefined), 125)
      return () => window.clearTimeout(timer)
    }
    const controller = new AbortController()
    const options = { capture: true, signal: controller.signal }
    const clear = () => show(undefined)
    const onOtherSlider = (event: Event) => {
      const target = event.target
      if (target !== input && target instanceof HTMLInputElement && target.matches('[data-range]:enabled'))
        clear()
    }
    window.addEventListener('blur', clear, options)
    window.addEventListener(
      'keydown',
      (event) => {
        if (event.key !== 'Escape' || event.isComposing) return
        // Dismiss the active hint before cancelling a dialog with unsaved changes.
        // A pointer resting on a slider must not swallow another control's Escape.
        if (event.target === input) {
          event.preventDefault()
          event.stopPropagation()
        }
        clear()
      },
      options,
    )
    if (mode === 'drag') {
      window.addEventListener(
        'pointerup',
        (event) => {
          if (event.pointerId !== pointerId) return
          if (event.pointerType === 'mouse' && input.matches(':hover')) show({ input, mode: 'hover' })
          else clear()
        },
        options,
      )
      window.addEventListener(
        'pointercancel',
        (event) => {
          if (event.pointerId === pointerId) clear()
        },
        options,
      )
    } else {
      // A keyboard-focused slider can coexist with a hovered sibling.
      window.addEventListener('pointerover', onOtherSlider, options)
      window.addEventListener('focusin', onOtherSlider, options)
    }
    return () => controller.abort()
  }, [anchor, props.disabled])
  return (
    <>
      <input
        {...props}
        type="range"
        data-range=""
        min={min}
        max={max}
        value={value}
        style={{ '--filled': fraction * 100 + '%' } as CSSProperties}
        onPointerEnter={(e) => {
          if (e.pointerType !== 'touch' && !e.buttons && e.currentTarget.matches(':enabled'))
            show({ input: e.currentTarget, mode: 'hover' })
        }}
        onPointerDown={(e) => {
          if (e.isPrimary && e.button === 0 && e.currentTarget.matches(':enabled'))
            show({ input: e.currentTarget, mode: 'drag', pointerId: e.pointerId })
        }}
        onPointerLeave={() => {
          if (anchor?.mode === 'hover') show({ input: anchor.input, mode: 'leaving' })
        }}
        onFocus={(e) => {
          if (e.currentTarget.matches(':focus-visible') && anchor?.mode !== 'drag')
            show({ input: e.currentTarget, mode: 'keyboard' })
        }}
        onKeyDown={(e) => {
          if (
            ['Home', 'End', 'ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'].includes(
              e.key,
            )
          )
            show({ input: e.currentTarget, mode: 'keyboard' })
        }}
        onBlur={() => show(undefined)}
      />
      {anchor && !props.disabled && (
        <RangeTip
          input={anchor.input}
          value={value}
          text={props['aria-valuetext']}
          leaving={anchor.mode === 'leaving'}
        />
      )}
    </>
  )
}
