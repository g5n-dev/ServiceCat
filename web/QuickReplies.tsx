import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { ChevronDown, MessageSquareText } from 'lucide-react'
import { useT } from './i18n'
import './quick-replies.css'

type Props = {
  input: RefObject<HTMLTextAreaElement | null>
  lines: string[]
  write: (text: string) => void
  disabled: boolean
  compact?: boolean
}

export function QuickReplies({ input, lines, write, disabled, compact }: Props) {
  const tr = useT()
  const [expanded, set] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const id = useId()
  const open = expanded && !disabled
  useEffect(() => {
    const field = input.current
    if (disabled) {
      set(false)
      return
    }
    function shortcut(e: globalThis.KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key === '/' && !e.isComposing && e.keyCode !== 229 && !e.repeat) {
        e.preventDefault()
        set(true)
      }
    }
    field?.addEventListener('keydown', shortcut)
    return () => field?.removeEventListener('keydown', shortcut)
  }, [input, disabled])
  useLayoutEffect(() => {
    if (!open) return
    panel.current?.querySelector('button')?.focus({ preventScroll: true })
    const outside = (e: Event) => {
      if (!trigger.current?.contains(e.target as Node) && !panel.current?.contains(e.target as Node))
        set(false)
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
    }
  }, [open])
  function insert(line: string) {
    const field = input.current
    if (!field || field.readOnly) return
    const { selectionStart: start, selectionEnd: end, value, maxLength } = field
    const limit = maxLength - value.length + end - start
    if (limit < line.length) {
      field.setCustomValidity(tr('剩余字数不足，请先精简草稿。'))
      field.reportValidity()
      field.setCustomValidity('')
      return
    }
    // Keep any suffix, including attachments tracked by the parent. Never send here.
    field.setRangeText(line, start, end, 'end')
    write(field.value)
    set(false)
    field.focus({ preventScroll: true })
  }
  return (
    <>
      <button
        type="button"
        ref={trigger}
        className={compact ? 'icon-btn reply-trigger' : 'sc-templates reply-trigger'}
        title={tr('常用语')}
        aria-label={tr('常用语')}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        disabled={disabled}
        onClick={() => set(!open)}
      >
        <MessageSquareText size={compact ? 17 : 15} />
        {!compact && (
          <>
            {tr('常用语')}
            <ChevronDown size={13} />
          </>
        )}
      </button>
      {open && (
        <div
          id={id}
          ref={panel}
          role="group"
          aria-label={tr('插入常用语')}
          className="quick-replies panel"
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
            if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              set(false)
              input.current?.focus({ preventScroll: true })
              return
            }
            if (e.key === 'Enter' && e.repeat) e.preventDefault()
            if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return
            e.preventDefault()
            const options = Array.from(e.currentTarget.querySelectorAll('button'))
            const i = options.indexOf(e.target as HTMLButtonElement)
            const next =
              e.key === 'Home'
                ? 0
                : e.key === 'End'
                  ? options.length - 1
                  : (i + (e.key === 'ArrowUp' ? -1 : 1) + options.length) % options.length
            options[next]?.focus()
          }}
        >
          <div>
            <b>{tr('插入常用语')}</b>
            <kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'} /</kbd>
          </div>
          {lines.map((line) => (
            <button key={line} type="button" onClick={() => insert(line)}>
              {line}
            </button>
          ))}
        </div>
      )}
    </>
  )
}
