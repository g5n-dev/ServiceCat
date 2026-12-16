import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react'
import { useContext, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Language, useT } from './i18n'

// Use calendar arithmetic rather than 24-hour steps across DST transitions.
function iso(d: Date) {
  return [
    String(d.getFullYear()).padStart(4, '0'),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-')
}
function shift(day: string, days = 0, months = 0) {
  const d = new Date(day + 'T12:00:00')
  if (months) {
    const wanted = d.getDate()
    d.setMonth(d.getMonth() + months + 1, 0)
    d.setDate(Math.min(wanted, d.getDate()))
  }
  d.setDate(d.getDate() + days)
  return d
}

type Props = {
  field: 'start' | 'end'
  start: string
  end: string
  invalid: boolean
  help: string
  pick: (date: string) => void
}

export function CalendarField({ field, start, end, invalid, help, pick }: Props) {
  const tr = useT()
  const lang = useContext(Language)
  const label = tr(field === 'start' ? '开始日期' : '结束日期')
  const value = field === 'start' ? start : end
  const min = field === 'end' && start ? start : '0001-01-01'
  const max = field === 'start' && end ? end : '9999-12-31'
  const clamp = (day: string) => (day < min ? min : day > max ? max : day)
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const [cursor, setCursor] = useState('')
  const today = iso(new Date())
  const month = cursor.slice(0, 7)
  const first = month + '-01'
  const weekStart = lang === 'zh-CN' ? 1 : 0
  const weekday = (day: string) => (shift(day).getDay() + 7 - weekStart) % 7
  const offset = weekday(first)
  const length = shift(first, -1, 1).getDate()
  function move(days: number, months = 0) {
    const d = shift(cursor, days, months)
    setCursor(clamp(d.getFullYear() < 1 ? min : d.getFullYear() > 9999 ? max : iso(d)))
  }
  function close() {
    panel.current?.hidePopover()
    trigger.current?.focus({ preventScroll: true })
  }
  function select(day: string) {
    close()
    pick(day)
  }
  function navigate(e: KeyboardEvent) {
    const steps: Record<string, number> = {
      ArrowLeft: -1,
      ArrowRight: 1,
      ArrowUp: -7,
      ArrowDown: 7,
      Home: -weekday(cursor),
      End: 6 - weekday(cursor),
    }
    if (e.key === 'Escape') close()
    else if (e.key === 'PageDown' || e.key === 'PageUp')
      move(0, (e.key === 'PageDown' ? 1 : -1) * (e.shiftKey ? 12 : 1))
    else if (Object.hasOwn(steps, e.key)) move(steps[e.key])
    else return
    e.preventDefault()
    e.stopPropagation()
  }

  // A top-layer popover can escape the scrolling workbench without losing its
  // theme or the browser's light-dismiss and tab navigation semantics.
  useLayoutEffect(() => {
    if (!month) return
    const box = panel.current!
    const anchor = trigger.current!
    function position() {
      const rect = anchor.getBoundingClientRect()
      const top = rect.bottom + 10
      const height = box.offsetHeight
      const above = top + height > innerHeight - 8 && rect.top > innerHeight - rect.bottom
      box.style.left =
        Math.max(8, Math.min(rect.right + 4 - box.offsetWidth, innerWidth - box.offsetWidth - 8)) + 'px'
      box.style.top =
        Math.max(8, Math.min(above ? rect.top - height - 10 : top, innerHeight - height - 8)) + 'px'
    }
    position()
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
    }
  }, [month])
  useLayoutEffect(() => {
    if (cursor)
      panel.current?.querySelector<HTMLButtonElement>('[tabindex="0"]')?.focus({ preventScroll: true })
  }, [cursor])

  return (
    <div className="df-field">
      <label htmlFor={id}>{label}</label>
      <div className="df-input">
        <input
          id={id}
          type="date"
          value={value}
          min={min}
          max={max}
          aria-invalid={invalid}
          aria-describedby={help}
          onKeyDown={(e) => {
            if ((e.key === 'F4' || (e.altKey && e.key === 'ArrowDown')) && trigger.current?.offsetWidth) {
              e.preventDefault()
              trigger.current.click()
            }
          }}
          onChange={(e) => {
            if (e.target.value.length <= 10) pick(e.target.value)
          }}
        />
        <button
          type="button"
          ref={trigger}
          className="df-trigger"
          popoverTarget={id + '-calendar'}
          aria-label={tr(field === 'start' ? '打开起始日历' : '打开截止日历')}
          aria-haspopup="dialog"
          aria-expanded={!!cursor}
        >
          <CalendarDays size={16} />
        </button>
      </div>
      <div
        id={id + '-calendar'}
        ref={panel}
        popover="auto"
        role="dialog"
        aria-label={tr('选择日期')}
        className="df-calendar"
        onToggle={(e) => setCursor(e.newState === 'open' ? clamp(value || start || end || today) : '')}
        onKeyDown={navigate}
        onBlur={(e) => {
          if (
            e.relatedTarget &&
            !e.currentTarget.contains(e.relatedTarget) &&
            e.relatedTarget !== trigger.current
          )
            e.currentTarget.hidePopover()
        }}
      >
        {cursor && (
          <>
            <div className="df-month">
              <button
                type="button"
                className="df-prev"
                aria-label={tr('上个月')}
                disabled={month <= min.slice(0, 7)}
                onClick={() => move(0, -1)}
              >
                <ChevronLeft size={16} />
              </button>
              <strong aria-live="polite">
                {shift(first).toLocaleDateString(lang, { year: 'numeric', month: 'long' })}
              </strong>
              <button
                type="button"
                className="df-next"
                aria-label={tr('下个月')}
                disabled={month >= max.slice(0, 7)}
                onClick={() => move(0, 1)}
              >
                <ChevronRight size={16} />
              </button>
            </div>
            <div className="df-days">
              {Array.from({ length: 7 }, (_, i) => (
                <span aria-hidden="true" key={i}>
                  {shift('2024-01-07', i + weekStart).toLocaleDateString(lang, {
                    weekday: lang === 'en' ? 'short' : 'narrow',
                  })}
                </span>
              ))}
              {Array.from({ length }, (_, i) => {
                const day = month + '-' + String(i + 1).padStart(2, '0')
                return (
                  <button
                    key={day}
                    type="button"
                    data-date={day}
                    disabled={day < min || day > max}
                    style={i === 0 ? { gridColumnStart: offset + 1 } : undefined}
                    tabIndex={cursor === day ? 0 : -1}
                    aria-label={shift(day).toLocaleDateString(lang, { dateStyle: 'full' })}
                    aria-current={day === today ? 'date' : undefined}
                    aria-pressed={day === value}
                    className={start && end && day >= start && day <= end ? 'df-between' : ''}
                    data-left={day === start || i === 0 || (offset + i) % 7 === 0 || undefined}
                    data-right={day === end || i === length - 1 || (offset + i) % 7 === 6 || undefined}
                    onFocus={() => setCursor(day)}
                    onClick={() => select(day)}
                  >
                    {i + 1}
                  </button>
                )
              })}
            </div>
            <div className="df-actions">
              <button type="button" className="df-reset" disabled={!value} onClick={() => select('')}>
                {tr('清空此项')}
              </button>
              <button
                type="button"
                className="df-today"
                disabled={today < min || today > max}
                onClick={() => select(today)}
              >
                {tr('今天')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
